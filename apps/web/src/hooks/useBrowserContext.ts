import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BrowserContextAudioStatus,
  BrowserContextSseEvent,
  BrowserContextStatusResponse,
  BrowserTabsStatusSummary,
  CoderPadStatusSummary,
  DetectedBrowserQuestion,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { nativeBridge } from '../native-bridge.js';

const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
const MAX_LOCAL_QUESTIONS = 20;

export interface PendingBrowserAnswerRequest {
  seq: number;
  question: DetectedBrowserQuestion;
}

export interface UseBrowserContextResult {
  status: BrowserContextStatusResponse | null;
  coderpad: CoderPadStatusSummary | null;
  tabs: BrowserTabsStatusSummary | null;
  audio: BrowserContextAudioStatus | null;
  questions: readonly DetectedBrowserQuestion[];
  pendingAnswerRequest: PendingBrowserAnswerRequest | null;
  consumePendingAnswerRequest: (seq: number) => void;
  dismissQuestion: (id: string) => Promise<void>;
  clearContext: () => Promise<void>;
}

/**
 * Format the prompt sent when a user clicks a detected question chip (or triggers
 * "Answer in PA" from the Chrome extension). Kept pure so tests and all panes
 * share the exact same wording.
 */
export function buildDetectedQuestionAnswerPrompt(
  question: DetectedBrowserQuestion,
  opts?: {
    hasOpenNote?: boolean;
    coderpad?: CoderPadStatusSummary | null;
  },
): string {
  const clean = question.text.replace(/\s+/g, ' ').trim();
  const hints: string[] = [];
  if (opts?.hasOpenNote) {
    hints.push('the currently open note');
  }
  if (opts?.coderpad?.connected) {
    const active = opts.coderpad.activeFile ? ` (${opts.coderpad.activeFile})` : '';
    hints.push(`my live CoderPad code${active} via get_coderpad_snapshot`);
  }
  const contextClause =
    hints.length > 0
      ? ` Use ${hints.join(' and ')} when relevant, and check get_live_audio_transcript if more spoken context helps.`
      : ' Check get_live_audio_transcript or get_coderpad_snapshot if relevant.';
  return `Answer this detected question concisely and directly:${contextClause}\n\nQuestion: ${clean}`;
}

function upsertQuestion(
  list: readonly DetectedBrowserQuestion[],
  incoming: DetectedBrowserQuestion,
): DetectedBrowserQuestion[] {
  const without = list.filter((q) => q.id !== incoming.id);
  const next = [...without, incoming];
  return next.length > MAX_LOCAL_QUESTIONS ? next.slice(-MAX_LOCAL_QUESTIONS) : next;
}

/**
 * Subscribe to the backend's Browser Context & Audio Bridge SSE stream
 * (`GET /api/browser-context/events`, proxied transparently through Hub).
 *
 * Streams live CoderPad status, audio transcript stats, detected spoken
 * questions, and extension-triggered `answer_requested` events. Pauses cleanly
 * when `enabled` is false or the tab is backgrounded (`document.hidden`).
 */
export function useBrowserContext(options: {
  enabled?: boolean;
  onApiError?: (error: unknown) => void;
} = {}): UseBrowserContextResult {
  const { enabled = true, onApiError } = options;
  const api = useHostApi();
  const onApiErrorRef = useRef(onApiError);
  onApiErrorRef.current = onApiError;

  const [status, setStatus] = useState<BrowserContextStatusResponse | null>(null);
  const [pendingAnswerRequest, setPendingAnswerRequest] =
    useState<PendingBrowserAnswerRequest | null>(null);
  const answerSeqRef = useRef(0);

  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.hidden,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    if (!enabled || !visible) return;
    let cancelled = false;
    let fatalStopped = false;
    let attempt = 0;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const applyEvent = (event: BrowserContextSseEvent): void => {
      if (cancelled) return;
      attempt = 0;
      switch (event.kind) {
        case 'snapshot':
          setStatus(event.status);
          break;
        case 'coderpad_updated':
          setStatus((prev) =>
            prev
              ? { ...prev, coderpad: event.coderpad }
              : {
                  pairedCount: 0,
                  coderpad: event.coderpad,
                  audio: { voiceEnabled: false, utteranceCount: 0, lastUtteranceAt: null },
                  questions: [],
                },
          );
          break;
        case 'tabs_updated':
          setStatus((prev) =>
            prev
              ? { ...prev, tabs: event.tabs }
              : {
                  pairedCount: 0,
                  coderpad: null,
                  tabs: event.tabs,
                  audio: { voiceEnabled: false, utteranceCount: 0, lastUtteranceAt: null },
                  questions: [],
                },
          );
          break;
        case 'transcript_updated':
          setStatus((prev) =>
            prev
              ? { ...prev, audio: event.audio }
              : {
                  pairedCount: 0,
                  coderpad: null,
                  audio: event.audio,
                  questions: [],
                },
          );
          break;
        case 'question_detected':
          setStatus((prev) => {
            const base: BrowserContextStatusResponse = prev ?? {
              pairedCount: 0,
              coderpad: null,
              audio: { voiceEnabled: false, utteranceCount: 0, lastUtteranceAt: null },
              questions: [],
            };
            return {
              ...base,
              questions: upsertQuestion(base.questions, event.question),
            };
          });
          break;
        case 'question_dismissed':
          setStatus((prev) =>
            prev
              ? { ...prev, questions: prev.questions.filter((q) => q.id !== event.questionId) }
              : prev,
          );
          break;
        case 'answer_requested':
          answerSeqRef.current += 1;
          setPendingAnswerRequest({
            seq: answerSeqRef.current,
            question: event.question,
          });
          break;
        case 'context_cleared':
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  coderpad: null,
                  tabs: prev.tabs
                    ? { ...prev.tabs, totalCount: 0, readableCount: 0, updatedAt: null }
                    : prev.tabs,
                  audio: {
                    ...prev.audio,
                    utteranceCount: 0,
                    lastUtteranceAt: null,
                  },
                  questions: [],
                }
              : prev,
          );
          break;
      }
    };

    const connect = (): void => {
      if (cancelled || fatalStopped) return;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      controller?.abort();
      const ac = new AbortController();
      controller = ac;
      void api
        .subscribeBrowserContextEvents(applyEvent, ac.signal)
        .then(() => {
          if (cancelled || ac.signal.aborted) return;
          scheduleReconnect();
        })
        .catch((err) => {
          if (cancelled || ac.signal.aborted) return;
          if (err instanceof ApiError) {
            if (err.isUnauthorized) {
              fatalStopped = true;
              onApiErrorRef.current?.(err);
              return;
            }
            if (err.status === 404 || err.status === 403) {
              // Older backend without `/api/browser-context/events` — stop retrying.
              fatalStopped = true;
              return;
            }
          }
          scheduleReconnect();
        });
    };

    const scheduleReconnect = (): void => {
      if (cancelled || fatalStopped) return;
      if (timer !== null) clearTimeout(timer);
      const delay =
        RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)] ?? 15_000;
      attempt += 1;
      timer = setTimeout(() => {
        timer = null;
        connect();
      }, delay);
    };

    const unsubNetworkChange = nativeBridge.onNetworkChange((detail) => {
      if (cancelled || fatalStopped || !detail.online) return;
      attempt = 0;
      connect();
    });

    connect();

    return () => {
      cancelled = true;
      unsubNetworkChange();
      if (timer !== null) clearTimeout(timer);
      controller?.abort();
    };
  }, [api, enabled, visible]);

  const dismissQuestion = useCallback(
    async (id: string) => {
      setStatus((prev) =>
        prev ? { ...prev, questions: prev.questions.filter((q) => q.id !== id) } : prev,
      );
      try {
        await api.dismissBrowserContextQuestion(id);
      } catch (err) {
        if (err instanceof ApiError && err.isUnauthorized) {
          onApiErrorRef.current?.(err);
        }
      }
    },
    [api],
  );

  const clearContext = useCallback(async () => {
    try {
      await api.clearBrowserContext();
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              coderpad: null,
              audio: { ...prev.audio, utteranceCount: 0, lastUtteranceAt: null },
              questions: [],
            }
          : prev,
      );
    } catch (err) {
      if (err instanceof ApiError && err.isUnauthorized) {
        onApiErrorRef.current?.(err);
      }
    }
  }, [api]);

  const consumePendingAnswerRequest = useCallback((seq: number) => {
    setPendingAnswerRequest((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  return {
    status,
    coderpad: status?.coderpad ?? null,
    tabs: status?.tabs ?? null,
    audio: status?.audio ?? null,
    questions: status?.questions ?? [],
    pendingAnswerRequest,
    consumePendingAnswerRequest,
    dismissQuestion,
    clearContext,
  };
}
