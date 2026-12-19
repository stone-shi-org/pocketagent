/**
 * PA-317: OpenAI-compatible `/v1/realtime` streaming STT worker.
 *
 * Ported from `my-meeting-notes/app/routers/live_caption.py` (`channel_worker`,
 * `_open_session`, `_transcription_session_update`, `_handle_realtime_event`):
 * - Connects to `ws(s)://.../v1/realtime?model=<model>` with optional
 *   `Authorization: Bearer <apiKey>`.
 * - Switches the freshly-opened session from full voice-assistant mode into
 *   passive transcription-only mode (`session.type = 'transcription'`,
 *   `turn_detection: null`, optional `language`) before forwarding audio,
 *   because server VAD starves continuous speech until a long pause and rejects
 *   manual commits.
 * - Forwards raw 16 kHz mono PCM16 chunks as base64 `input_audio_buffer.append`
 *   and manually commits on a configurable cadence (default 1.5 s) ONLY when
 *   new audio arrived since the previous commit, plus on `{ type: 'stop' }`.
 *
 * Epic PA-315 invariant: audio bytes and transcript text are NEVER logged or
 * written to disk.
 */

import type { FastifyBaseLogger } from 'fastify';
import { WebSocket } from 'ws';
import { errorCodeOf } from '@pocketagent/node-kit';
import {
  VoiceStreamCloseCode,
  type VoiceStreamServerMessage,
  type VoiceStreamStatusState,
} from '@pocketagent/protocol';
import type { VoiceUpstreamStream } from './live-stt-grpc-stream.js';

/** Default cadence for manual `input_audio_buffer.commit` ticks while audio arrives. */
export const DEFAULT_REALTIME_COMMIT_INTERVAL_MS = 1_500;

/** Default timeout waiting for upstream WS connect + `session.created` + `session.updated`. */
export const DEFAULT_REALTIME_OPEN_TIMEOUT_MS = 10_000;

/** Default bounded wait for in-flight commit(s) to finish after client `{ type: 'stop' }`. */
export const DEFAULT_REALTIME_FINALIZE_TIMEOUT_MS = 5_000;

/** Maximum PCM16 bytes buffered in memory while waiting for the upstream handshake to complete. */
const MAX_PRE_READY_BUFFER_BYTES = 2 * 1024 * 1024;

export interface OpenAiRealtimeStreamOptions {
  /** Provider base URL (e.g. `https://api.openai.com/v1` or `http://127.0.0.1:8080`). */
  baseUrl: string;
  /** Upstream realtime model ID. */
  model: string;
  /** ISO-639-1 / BCP-47 language hint, or `''` for auto-detect (omitted in `session.update`). */
  language: string;
  /** Optional provider API key; sent as `Authorization: Bearer <apiKey>` only when non-empty. */
  apiKey: string | null;
  /** Optional catalog punctuation hint to propagate in `info`. */
  hasPunctuation?: boolean | null;
  /** Send one JSON frame down to the browser WebSocket. */
  send: (message: VoiceStreamServerMessage) => void;
  /** Close the browser WebSocket cleanly or with an application close code. */
  close: (code: number, reason: string) => void;
  /** Server logger — strictly non-sensitive metadata only. */
  logger: Pick<FastifyBaseLogger, 'info' | 'warn' | 'debug'>;
  /** Commit cadence in ms when new audio has arrived (default 1500 ms). */
  commitIntervalMs?: number;
  /** Handshake timeout in ms (default 10000 ms). */
  openTimeoutMs?: number;
  /** Finalize wait timeout in ms after client `{ type: 'stop' }` (default 5000 ms). */
  finalizeTimeoutMs?: number;
}

/**
 * Derives the upstream `ws://` or `wss://` `/v1/realtime?model=<model>` URL
 * from a provider's HTTP(S)/WS(S) `baseUrl`.
 */
export function buildOpenAiRealtimeUrl(baseUrl: string, model: string): string {
  const trimmed = baseUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  } else if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error(`Unsupported realtime provider URL protocol: ${parsed.protocol}`);
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (/\/realtime$/i.test(cleanPath)) {
    parsed.pathname = cleanPath;
  } else if (/\/v\d+(?:alpha|beta)?$/i.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/realtime`;
  } else {
    parsed.pathname = `${cleanPath}/v1/realtime`;
  }

  const trimmedModel = model.trim();
  if (trimmedModel.length > 0) {
    parsed.searchParams.set('model', trimmedModel);
  }
  return parsed.toString();
}

export interface RealtimeSessionUpdatePayload {
  type: 'session.update';
  session: {
    type: 'transcription';
    audio: {
      input: {
        turn_detection: null;
        transcription: {
          model?: string;
          language?: string;
        };
      };
    };
  };
}

/**
 * Builds the `session.update` payload switching a freshly-opened `/v1/realtime`
 * connection into passive transcription-only mode with server VAD disabled.
 * Omits `language` when empty so the upstream model auto-detects language.
 */
export function buildTranscriptionSessionUpdate(
  model: string,
  language: string | null | undefined,
): RealtimeSessionUpdatePayload {
  const transcription: { model?: string; language?: string } = {};
  const trimmedModel = model.trim();
  if (trimmedModel.length > 0) {
    transcription.model = trimmedModel;
  }
  const trimmedLang = (language ?? '').trim();
  if (trimmedLang.length > 0) {
    transcription.language = trimmedLang;
  }
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          turn_detection: null,
          transcription,
        },
      },
    },
  };
}

export interface MappedRealtimeEvent {
  nextPartial: string;
  partial?: string;
  commit?: string;
  status?: VoiceStreamStatusState;
  warning?: string;
  completed: boolean;
  failed: boolean;
  isError: boolean;
}

function extractRealtimeErrorMessage(rawError: unknown, fallback: string): string {
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError.trim();
  }
  if (rawError && typeof rawError === 'object') {
    const msg = (rawError as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg.trim();
    }
  }
  return fallback;
}

/**
 * Pure event mapper ported from `live_caption.py`'s `_handle_realtime_event`:
 * maps one `/v1/realtime` server event onto browser relay actions.
 */
export function mapOpenAiRealtimeEvent(
  event: Record<string, unknown>,
  partialSoFar: string,
): MappedRealtimeEvent {
  const etype = typeof event.type === 'string' ? event.type : '';
  if (etype === 'conversation.item.input_audio_transcription.delta') {
    const piece = typeof event.delta === 'string' ? event.delta : '';
    const updated = partialSoFar + piece;
    return {
      nextPartial: updated,
      ...(updated.length > 0 ? { partial: updated } : {}),
      completed: false,
      failed: false,
      isError: false,
    };
  }
  if (etype === 'conversation.item.input_audio_transcription.completed') {
    const text = typeof event.transcript === 'string' ? event.transcript.trim() : '';
    return {
      nextPartial: '',
      status: 'idle',
      ...(text.length > 0 ? { commit: text } : {}),
      completed: true,
      failed: false,
      isError: false,
    };
  }
  if (etype === 'conversation.item.input_audio_transcription.failed') {
    return {
      nextPartial: '',
      status: 'idle',
      warning: extractRealtimeErrorMessage(event.error, 'transcription failed'),
      completed: false,
      failed: true,
      isError: false,
    };
  }
  if (etype === 'error') {
    return {
      nextPartial: partialSoFar,
      warning: extractRealtimeErrorMessage(event.error, 'unknown realtime error'),
      completed: false,
      failed: false,
      isError: true,
    };
  }
  return {
    nextPartial: partialSoFar,
    completed: false,
    failed: false,
    isError: false,
  };
}

type StreamPhase =
  | 'connecting'
  | 'awaiting_created'
  | 'awaiting_updated'
  | 'ready'
  | 'stopping'
  | 'closed';

/**
 * Opens an upstream `/v1/realtime` WebSocket session, switches it to passive
 * transcription-only mode, and bridges audio/events to the browser WebSocket.
 */
export function startOpenAiRealtimeStream(
  options: OpenAiRealtimeStreamOptions,
): VoiceUpstreamStream {
  const commitIntervalMs = options.commitIntervalMs ?? DEFAULT_REALTIME_COMMIT_INTERVAL_MS;
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_REALTIME_OPEN_TIMEOUT_MS;
  const finalizeTimeoutMs = options.finalizeTimeoutMs ?? DEFAULT_REALTIME_FINALIZE_TIMEOUT_MS;

  let realtimeUrl: string;
  try {
    realtimeUrl = buildOpenAiRealtimeUrl(options.baseUrl, options.model);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid realtime provider URL.';
    options.send({ type: 'warning', message });
    options.close(VoiceStreamCloseCode.UPSTREAM_ERROR, 'invalid realtime url');
    return {
      pushAudio() {},
      stop() {},
      abort() {},
    };
  }

  const trimmedKey = options.apiKey?.trim() ?? '';
  const headers: Record<string, string> =
    trimmedKey.length > 0 ? { Authorization: `Bearer ${trimmedKey}` } : {};

  let phase: StreamPhase = 'connecting';
  let aborted = false;
  let status: VoiceStreamStatusState = 'idle';
  let pendingAudio = false;
  let inFlightCommits = 0;
  let partialState = '';
  let stopRequestedDuringHandshake = false;
  const preReadyChunks: Buffer[] = [];
  let preReadyBytes = 0;

  let openTimer: NodeJS.Timeout | null = null;
  let commitTimer: NodeJS.Timeout | null = null;
  let finalizeTimer: NodeJS.Timeout | null = null;

  const upstream = new WebSocket(realtimeUrl, {
    headers,
    handshakeTimeout: openTimeoutMs,
  });

  const clearTimers = (): void => {
    if (openTimer !== null) {
      clearTimeout(openTimer);
      openTimer = null;
    }
    if (commitTimer !== null) {
      clearInterval(commitTimer);
      commitTimer = null;
    }
    if (finalizeTimer !== null) {
      clearTimeout(finalizeTimer);
      finalizeTimer = null;
    }
  };

  const closeUpstream = (terminate: boolean): void => {
    try {
      if (terminate) {
        upstream.terminate();
      } else if (
        upstream.readyState === WebSocket.OPEN ||
        upstream.readyState === WebSocket.CONNECTING
      ) {
        upstream.close(1000);
      }
    } catch {
      // Upstream already closed or destroyed.
    }
  };

  const emitStatus = (next: VoiceStreamStatusState): void => {
    if (phase === 'closed' || aborted || status === next) return;
    status = next;
    options.send({ type: 'status', state: next });
  };

  const finishClose = (code: number, reason: string, terminateUpstream = false): void => {
    if (phase === 'closed') return;
    phase = 'closed';
    clearTimers();
    preReadyChunks.length = 0;
    preReadyBytes = 0;
    closeUpstream(terminateUpstream);
    options.close(code, reason);
  };

  const sendUpstreamJson = (payload: unknown): boolean => {
    if (upstream.readyState !== WebSocket.OPEN) return false;
    try {
      upstream.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };

  const appendAudioNow = (chunk: Buffer): void => {
    if (chunk.length === 0) return;
    const sent = sendUpstreamJson({
      type: 'input_audio_buffer.append',
      audio: chunk.toString('base64'),
    });
    if (!sent) return;
    if (!pendingAudio) {
      pendingAudio = true;
      if (inFlightCommits === 0) {
        emitStatus('buffering');
      }
    }
  };

  const triggerCommit = (): boolean => {
    if (!pendingAudio) return false;
    pendingAudio = false;
    inFlightCommits += 1;
    emitStatus('calling');
    const sent = sendUpstreamJson({ type: 'input_audio_buffer.commit' });
    if (!sent) {
      inFlightCommits = Math.max(0, inFlightCommits - 1);
      return false;
    }
    return true;
  };

  const completeStopFlush = (): void => {
    if (phase === 'closed' || aborted) return;
    options.send({ type: 'final', text: '' });
    emitStatus('idle');
    finishClose(1000, 'stream finished', false);
  };

  const beginStopFlush = (): void => {
    if (phase === 'closed' || aborted || phase === 'stopping') return;
    phase = 'stopping';
    if (commitTimer !== null) {
      clearInterval(commitTimer);
      commitTimer = null;
    }
    if (pendingAudio) {
      triggerCommit();
    }
    if (inFlightCommits === 0) {
      completeStopFlush();
      return;
    }
    finalizeTimer = setTimeout(() => {
      if (phase === 'closed' || aborted) return;
      options.logger.warn({ finalizeTimeoutMs }, 'openai realtime finalize timed out');
      options.send({
        type: 'warning',
        message: 'Timed out waiting for final transcript from realtime STT.',
      });
      finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'finalize timeout', true);
    }, finalizeTimeoutMs);
    finalizeTimer.unref?.();
  };

  openTimer = setTimeout(() => {
    if (
      phase === 'connecting' ||
      phase === 'awaiting_created' ||
      phase === 'awaiting_updated'
    ) {
      options.logger.warn({ openTimeoutMs }, 'openai realtime handshake timed out');
      options.send({
        type: 'warning',
        message: 'Timed out connecting to realtime STT service.',
      });
      finishClose(VoiceStreamCloseCode.UNAVAILABLE, 'realtime handshake timeout', true);
    }
  }, openTimeoutMs);
  openTimer.unref?.();

  upstream.on('open', () => {
    if (aborted || phase === 'closed') {
      closeUpstream(true);
      return;
    }
    phase = 'awaiting_created';
  });

  upstream.on('message', (raw) => {
    if (aborted || phase === 'closed') return;
    let parsed: unknown;
    try {
      const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)]).toString('utf8');
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const event = parsed as Record<string, unknown>;
    const etype = typeof event.type === 'string' ? event.type : '';

    if (phase === 'awaiting_created') {
      if (etype === 'error') {
        const message = extractRealtimeErrorMessage(event.error, 'realtime session rejected');
        options.logger.warn({ phase }, 'openai realtime session rejected on open');
        options.send({ type: 'warning', message });
        finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'realtime session rejected', false);
        return;
      }
      if (etype === 'session.created') {
        phase = 'awaiting_updated';
        const ok = sendUpstreamJson(
          buildTranscriptionSessionUpdate(options.model, options.language),
        );
        if (!ok) {
          options.send({ type: 'warning', message: 'Failed to send realtime session.update.' });
          finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'session.update send failed', true);
        }
        return;
      }
      options.logger.warn({ phase, eventType: etype }, 'unexpected openai realtime handshake event');
      options.send({
        type: 'warning',
        message: `Unexpected realtime handshake event: ${etype || 'unknown'}`,
      });
      finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'unexpected handshake event', false);
      return;
    }

    if (phase === 'awaiting_updated') {
      if (etype === 'error') {
        const message = extractRealtimeErrorMessage(event.error, 'session.update rejected');
        options.logger.warn({ phase }, 'openai realtime session.update rejected');
        options.send({ type: 'warning', message });
        finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'session.update rejected', false);
        return;
      }
      if (etype === 'session.updated') {
        if (openTimer !== null) {
          clearTimeout(openTimer);
          openTimer = null;
        }
        phase = 'ready';
        options.send({
          type: 'info',
          mode: 'openai_realtime',
          model: options.model,
          ...(typeof options.hasPunctuation === 'boolean'
            ? { hasPunctuation: options.hasPunctuation }
            : {}),
          supportsTurnDetection: false,
        });
        status = 'idle';
        options.send({ type: 'status', state: 'idle' });

        // Drain any PCM16 chunks buffered while the handshake was in flight.
        for (const buffered of preReadyChunks.splice(0)) {
          appendAudioNow(buffered);
        }
        preReadyBytes = 0;

        if (stopRequestedDuringHandshake) {
          beginStopFlush();
          return;
        }

        commitTimer = setInterval(() => {
          if (phase !== 'ready' || !pendingAudio) return;
          triggerCommit();
        }, commitIntervalMs);
        commitTimer.unref?.();
        return;
      }
      // Ignore any benign informational frame between session.created and session.updated;
      // openTimer still bounds the handshake strictly.
      return;
    }

    if (phase === 'ready' || phase === 'stopping') {
      const mapped = mapOpenAiRealtimeEvent(event, partialState);
      partialState = mapped.nextPartial;

      if (mapped.completed || mapped.failed) {
        inFlightCommits = Math.max(0, inFlightCommits - 1);
      }

      if (mapped.warning !== undefined) {
        options.logger.warn({ eventType: etype }, 'openai realtime stream warning');
        options.send({ type: 'warning', message: mapped.warning });
      }
      if (mapped.partial !== undefined) {
        options.send({ type: 'partial', text: mapped.partial });
      }
      if (mapped.commit !== undefined) {
        options.send({ type: 'commit', text: mapped.commit });
      }
      if (mapped.status !== undefined) {
        const nextStatus: VoiceStreamStatusState = pendingAudio
          ? 'buffering'
          : inFlightCommits > 0
            ? 'calling'
            : mapped.status;
        emitStatus(nextStatus);
      }

      if (phase === 'stopping') {
        if (mapped.isError && inFlightCommits > 0) {
          // E.g. upstream rejected a tiny trailing commit ("buffer too small");
          // decrement so clean stop does not stall until finalizeTimeoutMs.
          inFlightCommits = Math.max(0, inFlightCommits - 1);
        }
        if (inFlightCommits === 0) {
          completeStopFlush();
        }
      }
    }
  });

  upstream.on('unexpected-response', (_req, res) => {
    res.resume();
    if (aborted || phase === 'closed') return;
    const statusCode = res.statusCode ?? 502;
    options.logger.warn({ upstreamStatus: statusCode }, 'openai realtime upgrade rejected');
    options.send({
      type: 'warning',
      message: `Realtime STT service rejected the connection (HTTP ${statusCode}).`,
    });
    const closeCode =
      statusCode === 503 || statusCode === 429
        ? VoiceStreamCloseCode.UNAVAILABLE
        : VoiceStreamCloseCode.UPSTREAM_ERROR;
    finishClose(closeCode, `realtime http ${statusCode}`, true);
  });

  upstream.on('error', (err) => {
    if (aborted || phase === 'closed') return;
    options.logger.warn({ errCode: errorCodeOf(err) }, 'openai realtime socket error');
    options.send({
      type: 'warning',
      message: 'Could not reach realtime STT service.',
    });
    finishClose(VoiceStreamCloseCode.UNAVAILABLE, 'realtime connection error', true);
  });

  upstream.on('close', (code) => {
    if (aborted || phase === 'closed') return;
    if (
      phase === 'connecting' ||
      phase === 'awaiting_created' ||
      phase === 'awaiting_updated'
    ) {
      options.logger.warn({ upstreamCloseCode: code }, 'openai realtime closed during handshake');
      options.send({
        type: 'warning',
        message: 'Realtime STT service closed before the session became ready.',
      });
      finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'realtime handshake closed', false);
      return;
    }
    if (phase === 'stopping') {
      completeStopFlush();
      return;
    }
    emitStatus('idle');
    finishClose(
      code === 1000 ? 1000 : VoiceStreamCloseCode.UPSTREAM_ERROR,
      code === 1000 ? 'stream finished' : 'realtime upstream closed',
      false,
    );
  });

  return {
    pushAudio(chunk: Buffer): void {
      if (aborted || phase === 'closed' || phase === 'stopping' || chunk.length === 0) return;
      if (phase === 'ready') {
        appendAudioNow(chunk);
        return;
      }
      // Still connecting/handshaking: hold up to MAX_PRE_READY_BUFFER_BYTES so
      // initial syllables arriving right after WS open are not lost.
      while (preReadyBytes + chunk.length > MAX_PRE_READY_BUFFER_BYTES && preReadyChunks.length > 0) {
        const dropped = preReadyChunks.shift()!;
        preReadyBytes -= dropped.length;
      }
      if (chunk.length <= MAX_PRE_READY_BUFFER_BYTES) {
        preReadyChunks.push(Buffer.from(chunk));
        preReadyBytes += chunk.length;
      }
    },

    stop(): void {
      if (aborted || phase === 'closed' || phase === 'stopping') return;
      if (phase === 'ready') {
        beginStopFlush();
        return;
      }
      // Handshake has not finished yet.
      if (preReadyChunks.length === 0) {
        completeStopFlush();
        return;
      }
      stopRequestedDuringHandshake = true;
    },

    abort(): void {
      if (aborted) return;
      aborted = true;
      phase = 'closed';
      clearTimers();
      preReadyChunks.length = 0;
      preReadyBytes = 0;
      closeUpstream(true);
    },
  };
}
