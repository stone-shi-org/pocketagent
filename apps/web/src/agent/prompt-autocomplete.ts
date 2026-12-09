/**
 * PA-244: Per-host client cache & helpers for model-backed prompt autocomplete.
 *
 * Keeps `PromptBox` strictly compliant with the zero-network invariant when
 * `autocompleteModelId` is unset: we read `plannerSettings.autocompleteModelId`
 * once per host (cached in memory and kept in sync when Settings mutates it),
 * and `PromptBox` NEVER fires `POST /api/complete` (neither warm-up nor pause
 * continuation) while the cached setting is `null`.
 */

import type {
  AutocompleteContextLevel,
  AutocompleteDevice,
  PromptCompletionWireMode,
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
const inFlightLoads = new Map<string, Promise<string | null>>();

type ChangeListener = (hostId: string, modelId: string | null) => void;
const changeListeners = new Set<ChangeListener>();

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
  inFlightLoads.clear();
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
    lastAssistantReply: string | null;
    completePrompt: CompletePromptFn;
  }): boolean {
    if (!opts.enabled || opts.disabled) return false;
    if (this.abortController !== null) return false;
    const nowMs = this.now();
    if (nowMs - this.lastWarmupAt < WARMUP_COOLDOWN_MS) return false;
    this.lastWarmupAt = nowMs;

    const controller = new AbortController();
    this.abortController = controller;
    this.requestKind = 'warmup';
    void opts
      .completePrompt(
        {
          text: '',
          ...(opts.scope !== null ? { scope: opts.scope } : {}),
          ...(opts.lastAssistantReply ? { lastAssistantReply: opts.lastAssistantReply } : {}),
          warmup: true,
        },
        controller.signal,
      )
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
    recentPrompts?: readonly string[];
    lastAssistantReply: string | null;
    device?: AutocompleteDevice;
    contextLevel?: AutocompleteContextLevel;
    completePrompt: CompletePromptFn;
    onResult: (candidate: PendingModelCompletion) => void;
  }): void {
    const reqText = opts.text;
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
            ...(opts.recentPrompts && opts.recentPrompts.length > 0
              ? { recentPrompts: [...opts.recentPrompts] }
              : {}),
            ...(opts.lastAssistantReply ? { lastAssistantReply: opts.lastAssistantReply } : {}),
            ...(opts.device !== undefined ? { device: opts.device } : {}),
            ...(opts.contextLevel !== undefined ? { contextLevel: opts.contextLevel } : {}),
          },
          controller.signal,
        )
        .then((res) => {
          if (this.abortController === controller) {
            this.abortController = null;
            this.requestKind = null;
          }
          if (controller.signal.aborted || reqSeq !== this.seq) return;
          const completion = res?.completion ?? '';
          if (!completion) return;
          const candidate: PendingModelCompletion = {
            baseText: reqText,
            remainder: completion,
            ...(res.requestId !== undefined ? { requestId: res.requestId } : {}),
            ...(res.modelId !== undefined ? { modelId: res.modelId } : {}),
            ...(res.wireMode !== undefined ? { wireMode: res.wireMode } : {}),
            ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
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
