/**
 * PA-244: Per-host client cache & helpers for model-backed prompt autocomplete.
 *
 * Keeps `PromptBox` strictly compliant with the zero-network invariant when
 * `autocompleteModelId` is unset: we read `plannerSettings.autocompleteModelId`
 * once per host (cached in memory and kept in sync when Settings mutates it),
 * and `PromptBox` NEVER fires `POST /api/complete` (neither warm-up nor pause
 * continuation) while the cached setting is `null`.
 */

import {
  DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
  DEFAULT_NOTE_AUTOCOMPLETE_CONTEXT_LEVEL,
  DEFAULT_NOTE_AUTOCOMPLETE_MODE,
  DEFAULT_NOTE_DICTATION_CLEANUP_MODE,
  type AutocompleteContextLevel,
  type AutocompleteDevice,
  type NoteAutocompleteMode,
  type NoteDictationCleanupMode,
  type PromptCompletionWireMode,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { DEFAULT_HOST_ID } from '../api/host.js';
import type { TranscriptItem } from './transcript.js';

/** Typing pause before requesting a model continuation (`POST /api/complete`). */
export const MODEL_COMPLETION_DEBOUNCE_MS = 300;
/** Minimum cooldown between focus warm-up calls for the same scope. */
export const WARMUP_COOLDOWN_MS = 30_000;
/** Maximum characters of the last assistant reply forwarded as context. */
export const MAX_LAST_ASSISTANT_REPLY_CHARS = 600;

const modelIdCache = new Map<string, string | null>();
const logTextCache = new Map<string, boolean>();
const contextLevelCache = new Map<string, AutocompleteContextLevel>();
const noteAutocompleteModeCache = new Map<string, NoteAutocompleteMode>();
const noteAutocompleteContextLevelCache = new Map<string, AutocompleteContextLevel>();
const noteDictationCleanupModeCache = new Map<string, NoteDictationCleanupMode>();
const inFlightLoads = new Map<string, Promise<string | null>>();

type ChangeListener = (hostId: string, modelId: string | null) => void;
type ContextLevelChangeListener = (hostId: string, level: AutocompleteContextLevel) => void;
type NoteAutocompleteModeChangeListener = (hostId: string, mode: NoteAutocompleteMode) => void;
type NoteAutocompleteContextLevelChangeListener = (
  hostId: string,
  level: AutocompleteContextLevel,
) => void;
type NoteDictationCleanupModeChangeListener = (
  hostId: string,
  mode: NoteDictationCleanupMode,
) => void;
const changeListeners = new Set<ChangeListener>();
const contextLevelListeners = new Set<ContextLevelChangeListener>();
const noteAutocompleteModeListeners = new Set<NoteAutocompleteModeChangeListener>();
const noteAutocompleteContextLevelListeners = new Set<NoteAutocompleteContextLevelChangeListener>();
const noteDictationCleanupModeListeners = new Set<NoteDictationCleanupModeChangeListener>();

function keyFor(hostId: string): string {
  return hostId || DEFAULT_HOST_ID;
}

export function getCachedAutocompleteModelId(hostId: string): string | null | undefined {
  return modelIdCache.get(keyFor(hostId));
}

export function getCachedAutocompleteLogText(hostId: string): boolean {
  return logTextCache.get(keyFor(hostId)) ?? false;
}

export function setCachedAutocompleteLogText(hostId: string, enabled: boolean): void {
  logTextCache.set(keyFor(hostId), Boolean(enabled));
}

export function getCachedAutocompleteContextLevel(hostId: string): AutocompleteContextLevel {
  return contextLevelCache.get(keyFor(hostId)) ?? DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL;
}

export function setCachedAutocompleteContextLevel(
  hostId: string,
  level: AutocompleteContextLevel | null | undefined,
): void {
  const k = keyFor(hostId);
  const normalized: AutocompleteContextLevel =
    level === 'rich' ? 'rich' : DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL;
  const prev = contextLevelCache.get(k);
  contextLevelCache.set(k, normalized);
  if (prev !== normalized) {
    for (const listener of contextLevelListeners) {
      listener(k, normalized);
    }
  }
}

export function subscribeAutocompleteContextLevelChanged(
  listener: ContextLevelChangeListener,
): () => void {
  contextLevelListeners.add(listener);
  return () => {
    contextLevelListeners.delete(listener);
  };
}

export function getCachedNoteAutocompleteMode(hostId: string): NoteAutocompleteMode {
  return noteAutocompleteModeCache.get(keyFor(hostId)) ?? DEFAULT_NOTE_AUTOCOMPLETE_MODE;
}

export function setCachedNoteAutocompleteMode(
  hostId: string,
  mode: NoteAutocompleteMode | null | undefined,
): void {
  const k = keyFor(hostId);
  const normalized: NoteAutocompleteMode =
    mode === 'manual' || mode === 'auto' ? mode : DEFAULT_NOTE_AUTOCOMPLETE_MODE;
  const prev = noteAutocompleteModeCache.get(k);
  noteAutocompleteModeCache.set(k, normalized);
  if (prev !== normalized) {
    for (const listener of noteAutocompleteModeListeners) {
      listener(k, normalized);
    }
  }
}

export function subscribeNoteAutocompleteModeChanged(
  listener: NoteAutocompleteModeChangeListener,
): () => void {
  noteAutocompleteModeListeners.add(listener);
  return () => {
    noteAutocompleteModeListeners.delete(listener);
  };
}

export function getCachedNoteAutocompleteContextLevel(hostId: string): AutocompleteContextLevel {
  return (
    noteAutocompleteContextLevelCache.get(keyFor(hostId)) ?? DEFAULT_NOTE_AUTOCOMPLETE_CONTEXT_LEVEL
  );
}

export function setCachedNoteAutocompleteContextLevel(
  hostId: string,
  level: AutocompleteContextLevel | null | undefined,
): void {
  const k = keyFor(hostId);
  const normalized: AutocompleteContextLevel =
    level === 'rich' ? 'rich' : DEFAULT_NOTE_AUTOCOMPLETE_CONTEXT_LEVEL;
  const prev = noteAutocompleteContextLevelCache.get(k);
  noteAutocompleteContextLevelCache.set(k, normalized);
  if (prev !== normalized) {
    for (const listener of noteAutocompleteContextLevelListeners) {
      listener(k, normalized);
    }
  }
}

export function subscribeNoteAutocompleteContextLevelChanged(
  listener: NoteAutocompleteContextLevelChangeListener,
): () => void {
  noteAutocompleteContextLevelListeners.add(listener);
  return () => {
    noteAutocompleteContextLevelListeners.delete(listener);
  };
}

export function getCachedNoteDictationCleanupMode(hostId: string): NoteDictationCleanupMode {
  return noteDictationCleanupModeCache.get(keyFor(hostId)) ?? DEFAULT_NOTE_DICTATION_CLEANUP_MODE;
}

export function setCachedNoteDictationCleanupMode(
  hostId: string,
  mode: NoteDictationCleanupMode | null | undefined,
): void {
  const k = keyFor(hostId);
  const normalized: NoteDictationCleanupMode =
    mode === 'on-stop' || mode === 'live' ? mode : DEFAULT_NOTE_DICTATION_CLEANUP_MODE;
  const prev = noteDictationCleanupModeCache.get(k);
  noteDictationCleanupModeCache.set(k, normalized);
  if (prev !== normalized) {
    for (const listener of noteDictationCleanupModeListeners) {
      listener(k, normalized);
    }
  }
}

export function subscribeNoteDictationCleanupModeChanged(
  listener: NoteDictationCleanupModeChangeListener,
): () => void {
  noteDictationCleanupModeListeners.add(listener);
  return () => {
    noteDictationCleanupModeListeners.delete(listener);
  };
}

export function setCachedAutocompleteModelId(hostId: string, modelId: string | null): void {
  const k = keyFor(hostId);
  const normalized = modelId && modelId.trim().length > 0 ? modelId.trim() : null;
  const prev = modelIdCache.get(k);
  modelIdCache.set(k, normalized);
  if (prev !== normalized) {
    for (const listener of changeListeners) {
      listener(k, normalized);
    }
  }
}

export function subscribeAutocompleteModelChanged(listener: ChangeListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

export async function loadAutocompleteModelId(
  api: Pick<ApiClient, 'getPlannerSettings'>,
  hostId: string,
): Promise<string | null> {
  const k = keyFor(hostId);
  const cached = modelIdCache.get(k);
  if (cached !== undefined) return cached;

  const pending = inFlightLoads.get(k);
  if (pending) return pending;

  const promise = api
    .getPlannerSettings()
    .then((settings) => {
      const id = settings.autocompleteModelId ?? null;
      setCachedAutocompleteModelId(k, id);
      setCachedAutocompleteLogText(k, Boolean(settings.autocompleteLogText));
      setCachedAutocompleteContextLevel(k, settings.autocompleteContextLevel ?? 'basic');
      setCachedNoteAutocompleteMode(
        k,
        settings.noteAutocompleteMode ?? DEFAULT_NOTE_AUTOCOMPLETE_MODE,
      );
      setCachedNoteAutocompleteContextLevel(
        k,
        settings.noteAutocompleteContextLevel ?? DEFAULT_NOTE_AUTOCOMPLETE_CONTEXT_LEVEL,
      );
      setCachedNoteDictationCleanupMode(
        k,
        settings.noteDictationCleanupMode ?? DEFAULT_NOTE_DICTATION_CLEANUP_MODE,
      );
      return id;
    })
    .catch(() => null)
    .finally(() => {
      inFlightLoads.delete(k);
    });

  inFlightLoads.set(k, promise);
  return promise;
}

export function resetAutocompleteModelCache(): void {
  modelIdCache.clear();
  logTextCache.clear();
  contextLevelCache.clear();
  noteAutocompleteModeCache.clear();
  noteAutocompleteContextLevelCache.clear();
  inFlightLoads.clear();
}

const CLIENT_TOOL_SINGLE_PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'notebook_path',
  'target_file',
  'TargetFile',
  'AbsolutePath',
  'Path',
  'outputPath',
  'output_path',
  'fromPath',
  'toPath',
  'from_path',
  'to_path',
  'old_path',
  'new_path',
  'source',
  'destination',
  'dest',
  'relPath',
  'rel_path',
] as const;

const CLIENT_TOOL_ARRAY_PATH_KEYS = ['paths', 'files', 'file_paths', 'filePaths'] as const;

function normalizeClientToolPath(raw: string, cwd?: string | null): string | null {
  const trimmed = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!trimmed || trimmed.length > 260 || /^https?:\/\//i.test(trimmed)) return null;
  let rel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cwd) {
    const cleanCwd = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleanCwd && rel.startsWith(`${cleanCwd}/`)) {
      rel = rel.slice(cleanCwd.length + 1);
    }
  }
  rel = rel.replace(/\/+$/, '');
  if (!rel || rel === '.' || rel === '..' || rel === '/') return null;
  return rel;
}

export interface ClientAutocompleteConversationTail {
  recentUserPrompts: string[];
  touchedFiles: string[];
}

/**
 * PA-247: Extracts this chat's last two user prompts (already stripped of
 * attachments and note blocks by `userPromptView`) and the file paths touched
 * in the last turn from tool-call inputs ONLY (never raw tool output).
 * Used as a fallback when the server's live event buffer has no events yet
 * (e.g. `ChatPreviewPane` or a freshly resumed transcript).
 */
export function extractConversationTailForAutocomplete(
  items: readonly TranscriptItem[],
  cwd?: string | null,
): ClientAutocompleteConversationTail {
  const userPrompts: string[] = [];
  let lastUserIdx = -1;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item && item.type === 'text' && item.role === 'user') {
      lastUserIdx = i;
      const trimmed = item.text.trim();
      if (trimmed.length > 0) {
        userPrompts.push(trimmed.length > 1000 ? trimmed.slice(0, 1000) : trimmed);
      }
    }
  }

  let turnStartIdx = lastUserIdx;
  if (turnStartIdx === -1) {
    let seenTurn = false;
    turnStartIdx = 0;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]?.type === 'turn') {
        if (!seenTurn) seenTurn = true;
        else {
          turnStartIdx = i + 1;
          break;
        }
      }
    }
  }

  const touchedSet = new Set<string>();
  const touchedFiles: string[] = [];
  const pushPath = (val: unknown): void => {
    if (typeof val !== 'string') return;
    const norm = normalizeClientToolPath(val, cwd);
    if (norm && !touchedSet.has(norm)) {
      touchedSet.add(norm);
      touchedFiles.push(norm);
    }
  };

  for (let i = turnStartIdx; i < items.length; i += 1) {
    const item = items[i];
    if (!item || item.type !== 'tool') continue;
    if (item.filePath) pushPath(item.filePath);
    for (const key of CLIENT_TOOL_SINGLE_PATH_KEYS) {
      pushPath(item.input[key]);
    }
    for (const key of CLIENT_TOOL_ARRAY_PATH_KEYS) {
      const arr = item.input[key];
      if (Array.isArray(arr)) {
        for (const el of arr) pushPath(el);
      }
    }
    if (touchedFiles.length >= 20) break;
  }

  return {
    recentUserPrompts: userPrompts.slice(-2),
    touchedFiles: touchedFiles.slice(0, 20),
  };
}

/**
 * Extracts the most recent non-empty assistant text block from a transcript,
 * truncated to its tail (`MAX_LAST_ASSISTANT_REPLY_CHARS`) so the conclusion
 * and follow-up cues fit cleanly in the completion context window.
 */
export function extractLastAssistantReply(
  items: readonly TranscriptItem[],
  maxChars = MAX_LAST_ASSISTANT_REPLY_CHARS,
): string | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item && item.type === 'text' && item.role === 'assistant') {
      const trimmed = item.text.trim();
      if (trimmed.length === 0) continue;
      if (trimmed.length <= maxChars) return trimmed;
      return trimmed.slice(trimmed.length - maxChars).trimStart();
    }
  }
  return null;
}

export interface PendingModelCompletion {
  /** The prompt box text at the time the completion was requested. */
  baseText: string;
  /** The suffix returned by `POST /api/complete` for `baseText`. */
  remainder: string;
  /** PA-246: Server-minted completion request id for event correlation. */
  requestId?: string | null;
  /** PA-246: Model row id (`planner_models.id`) that answered. */
  modelId?: string | null;
  /** PA-246: Upstream wire mode that answered. */
  wireMode?: PromptCompletionWireMode | null;
  /** PA-246: Measured upstream latency in ms. */
  latencyMs?: number | null;
  /** PA-247: Context richness level that actually generated this completion. */
  contextLevel?: AutocompleteContextLevel;
}

/**
 * Checks whether a model completion returned for `reqText` still continues
 * `currentText` (either exact match or the user kept typing into the predicted
 * suffix), returning the remaining suffix for `currentText` or `null` if stale.
 */
export function resolveStillContinuingModelSuffix(
  currentText: string,
  candidate: PendingModelCompletion | null | undefined,
): string | null {
  if (!candidate || !candidate.remainder || !currentText) return null;
  if (currentText.length < candidate.baseText.length) return null;
  const fullText = candidate.baseText + candidate.remainder;
  if (fullText.length <= currentText.length) return null;
  if (!fullText.toLowerCase().startsWith(currentText.toLowerCase())) {
    return null;
  }
  return fullText.slice(currentText.length);
}

export type CompletePromptFn = ApiClient['completePrompt'];

/**
 * PA-244: Stateful async controller for one `PromptBox` instance.
 *
 * Enforces every client-side invariant:
 * - Strictly at most one request in flight per prompt box (a completion aborts
 *   any lingering warm-up; a new keystroke aborts any in-flight completion).
 * - Debounced (~300 ms typing pause) and immediately cancellable via AbortController.
 * - Stale answers (out-of-order seq, aborted signal, or no longer continuing
 *   `latestText`) are discarded silently.
 * - Never throws or blocks typing on slow/failing endpoints.
 */
export class ModelCompletionController {
  private abortController: AbortController | null = null;
  private requestKind: 'warmup' | 'completion' | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private lastWarmupAt = 0;
  private latestText = '';

  constructor(private readonly now: () => number = () => Date.now()) {}

  setLatestText(text: string): void {
    this.latestText = text;
  }

  get inFlightCount(): number {
    return this.abortController !== null ? 1 : 0;
  }

  resetSession(): void {
    this.lastWarmupAt = 0;
    this.cancel({ includeWarmup: true });
  }

  cancel(opts?: { includeWarmup?: boolean }): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (
      this.abortController !== null &&
      (opts?.includeWarmup || this.requestKind !== 'warmup')
    ) {
      this.abortController.abort();
      this.abortController = null;
      this.requestKind = null;
    }
    this.seq += 1;
  }

  triggerWarmup(opts: {
    enabled: boolean;
    disabled: boolean;
    scope: string | null;
    sessionId?: string;
    chatId?: string;
    projectPath?: string;
    lastAssistantReply: string | null;
    recentUserPrompts?: readonly string[];
    touchedFiles?: readonly string[];
    contextLevel?: AutocompleteContextLevel;
    onContextLevel?: (level: AutocompleteContextLevel) => void;
    completePrompt: CompletePromptFn;
  }): boolean {
    if (!opts.enabled || opts.disabled) return false;
    if (this.abortController !== null) return false;
    const nowMs = this.now();
    if (nowMs - this.lastWarmupAt < WARMUP_COOLDOWN_MS) return false;
    this.lastWarmupAt = nowMs;

    const isRich = opts.contextLevel === 'rich';
    const controller = new AbortController();
    this.abortController = controller;
    this.requestKind = 'warmup';
    void opts
      .completePrompt(
        {
          text: '',
          ...(opts.scope !== null ? { scope: opts.scope } : {}),
          ...(isRich && opts.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(isRich && opts.chatId ? { chatId: opts.chatId } : {}),
          ...(isRich && opts.projectPath ? { projectPath: opts.projectPath } : {}),
          ...(opts.lastAssistantReply ? { lastAssistantReply: opts.lastAssistantReply } : {}),
          ...(isRich && opts.recentUserPrompts && opts.recentUserPrompts.length > 0
            ? { recentUserPrompts: [...opts.recentUserPrompts] }
            : {}),
          ...(isRich && opts.touchedFiles && opts.touchedFiles.length > 0
            ? { touchedFiles: [...opts.touchedFiles] }
            : {}),
          warmup: true,
        },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted && (res?.contextLevel === 'basic' || res?.contextLevel === 'rich')) {
          opts.onContextLevel?.(res.contextLevel);
        }
      })
      .catch(() => {
        // Warm-up failures are silent.
      })
      .finally(() => {
        if (this.abortController === controller) {
          this.abortController = null;
          this.requestKind = null;
        }
      });
    return true;
  }

  scheduleCompletion(opts: {
    text: string;
    debounceMs: number;
    scope: string | null;
    sessionId?: string;
    chatId?: string;
    projectPath?: string;
    recentPrompts?: readonly string[];
    lastAssistantReply: string | null;
    recentUserPrompts?: readonly string[];
    touchedFiles?: readonly string[];
    device?: AutocompleteDevice;
    contextLevel?: AutocompleteContextLevel;
    onContextLevel?: (level: AutocompleteContextLevel) => void;
    completePrompt: CompletePromptFn;
    onResult: (candidate: PendingModelCompletion) => void;
  }): void {
    const reqText = opts.text;
    const isRich = opts.contextLevel === 'rich';
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.latestText !== reqText) return;
      // Guarantee strictly at most one request in flight (aborts any lingering warm-up too).
      if (this.abortController !== null) {
        this.abortController.abort();
        this.abortController = null;
        this.requestKind = null;
      }
      const controller = new AbortController();
      this.abortController = controller;
      this.requestKind = 'completion';
      const reqSeq = ++this.seq;

      void opts
        .completePrompt(
          {
            text: reqText,
            ...(opts.scope !== null ? { scope: opts.scope } : {}),
            ...(isRich && opts.sessionId ? { sessionId: opts.sessionId } : {}),
            ...(isRich && opts.chatId ? { chatId: opts.chatId } : {}),
            ...(isRich && opts.projectPath ? { projectPath: opts.projectPath } : {}),
            ...(opts.recentPrompts && opts.recentPrompts.length > 0
              ? { recentPrompts: [...opts.recentPrompts] }
              : {}),
            ...(opts.lastAssistantReply ? { lastAssistantReply: opts.lastAssistantReply } : {}),
            ...(isRich && opts.recentUserPrompts && opts.recentUserPrompts.length > 0
              ? { recentUserPrompts: [...opts.recentUserPrompts] }
              : {}),
            ...(isRich && opts.touchedFiles && opts.touchedFiles.length > 0
              ? { touchedFiles: [...opts.touchedFiles] }
              : {}),
            ...(opts.device !== undefined ? { device: opts.device } : {}),
          },
          controller.signal,
        )
        .then((res) => {
          if (this.abortController === controller) {
            this.abortController = null;
            this.requestKind = null;
          }
          if (controller.signal.aborted) return;
          // Sync stale per-tab cache from the server's authoritative contextLevel
          // even if completion was empty or a newer keystroke superseded seq.
          if (res?.contextLevel === 'basic' || res?.contextLevel === 'rich') {
            opts.onContextLevel?.(res.contextLevel);
          }
          if (reqSeq !== this.seq) return;
          const completion = res?.completion ?? '';
          if (!completion) return;
          const candidate: PendingModelCompletion = {
            baseText: reqText,
            remainder: completion,
            ...(res.requestId !== undefined ? { requestId: res.requestId } : {}),
            ...(res.modelId !== undefined ? { modelId: res.modelId } : {}),
            ...(res.wireMode !== undefined ? { wireMode: res.wireMode } : {}),
            ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
            ...(res.contextLevel !== undefined ? { contextLevel: res.contextLevel } : {}),
          };
          if (resolveStillContinuingModelSuffix(this.latestText, candidate) === null) {
            return;
          }
          opts.onResult(candidate);
        })
        .catch(() => {
          if (this.abortController === controller) {
            this.abortController = null;
            this.requestKind = null;
          }
        });
    }, opts.debounceMs);
  }
}
