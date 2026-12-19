/**
 * PA-317: `live-stt` bidirectional gRPC streaming worker (`livestt.v1.StreamingASR/Transcribe`).
 *
 * Bridges raw 16 kHz mono PCM16 frames from the browser WebSocket to a `live-stt`
 * gRPC server (`@grpc/grpc-js` + `@grpc/proto-loader`, pure JS with zero native
 * addons), so browsers never need gRPC-Web or upstream API keys.
 *
 * Transport security:
 * - Uses TLS (`grpc.credentials.createSsl()`) when `useTls` is true (derived from
 *   an `https://` provider `baseUrl` or an explicit `grpcs://` `grpcUrl`), and
 *   plaintext (`grpc.credentials.createInsecure()`) for bare `host:port` / `grpc://`
 *   / `http://`.
 * - Refuses to send `authorization` metadata over a plaintext channel to any
 *   non-loopback, non-private host (loopback, RFC1918, IPv6 ULA, link-local,
 *   `*.local`, and single-label local hostnames count as local), surfacing a
 *   `warning` + close rather than leaking credentials in clear or silently
 *   dropping them.
 *
 * Epic PA-315 invariant: audio bytes and transcript text are NEVER written to
 * disk or server logs. Only structural metadata (gRPC status codes, recycle
 * metrics, warning codes, TLS booleans) may be logged.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import type { FastifyBaseLogger } from 'fastify';
import {
  VOICE_STREAM_SAMPLE_RATE_HZ,
  VoiceStreamCloseCode,
  extractLiveSttGrpcScheme,
  isLocalOrPrivateGrpcHost,
  parseLiveSttGrpcHostPort,
  type VoiceStreamServerMessage,
  type VoiceStreamStatusState,
} from '@pocketagent/protocol';
import { LIVE_STT_DEFAULT_STT_MODEL_ID } from './voice-provider-client.js';

/** Default bounded wait for `Final` after client `{ type: 'stop' }` half-close. */
export const DEFAULT_GRPC_FINALIZE_TIMEOUT_MS = 5_000;

/**
 * Short grace window after `Final` arrives before closing the browser socket
 * if the gRPC server does not immediately close its read side.
 */
const FINAL_END_GRACE_MS = 150;

/**
 * Path to the vendored `livestt/v1/asr.proto`.
 * Resolves to `src/voice/proto/...` under `tsx`/`vitest` and `dist/voice/proto/...`
 * after `pnpm build` (copied by `@pocketagent/server`'s build script).
 */
export const ASR_PROTO_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'proto/livestt/v1/asr.proto',
);

export const ASR_PROTO_LOADER_OPTIONS: protoLoader.Options = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
};

/**
 * Common control interface implemented by both `live-stt` gRPC and OpenAI
 * `/v1/realtime` streaming workers so `routes/voice.ts` drives them uniformly.
 */
export interface VoiceUpstreamStream {
  /** Feed one raw 16 kHz mono PCM16 chunk to the upstream stream. */
  pushAudio(chunk: Buffer): void;
  /** Clean half-close / final commit so trailing words flush before closing. */
  stop(): void;
  /** Immediate cancellation on abrupt browser disconnect or server shutdown. */
  abort(): void;
}

export interface LiveSttGrpcStreamOptions {
  /** Effective `host:port` gRPC target (or optional `grpc://`/`grpcs://` URI, stripped before dialing). */
  grpcTarget: string;
  /**
   * Whether to dial `grpcTarget` over TLS (`grpc.credentials.createSsl()`).
   * Defaults to `true` when `grpcTarget` itself carries `grpcs://`/`https://`, else `false`.
   */
  useTls?: boolean;
  /** Upstream model key, or `null`/`''`/`'default'`/`'default-stt'` for server default. */
  model: string | null;
  /** ISO-639-1 / BCP-47 language hint, or `''` for model default / auto-detect. */
  language: string;
  /** Optional shared API key; sent as gRPC `authorization` metadata only when non-empty. */
  apiKey: string | null;
  /** Send one JSON frame down to the browser WebSocket. */
  send: (message: VoiceStreamServerMessage) => void;
  /** Close the browser WebSocket cleanly or with an application close code. */
  close: (code: number, reason: string) => void;
  /** Server logger — strictly non-sensitive metadata only. */
  logger: Pick<FastifyBaseLogger, 'info' | 'warn' | 'debug'>;
  /** Bounded timeout waiting for `Final` after client `{ type: 'stop' }`. */
  finalizeTimeoutMs?: number;
  /** Optional channel-credentials factory seam for unit tests. */
  createChannelCredentials?: (useTls: boolean, dialAddress: string) => grpc.ChannelCredentials;
}

/**
 * Creates the `@grpc/grpc-js` channel credentials for a `live-stt` stream:
 * TLS (`createSsl()`) when `useTls` is true, plaintext (`createInsecure()`) otherwise.
 */
export function createLiveSttGrpcChannelCredentials(useTls: boolean): grpc.ChannelCredentials {
  return useTls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure();
}

// ---------------------------------------------------------------------------
// Wire shapes matching `proto/livestt/v1/asr.proto` (`keepCase: true`)
// ---------------------------------------------------------------------------

interface LiveSttReadyMessage {
  model?: string;
  supports_turn_detection?: boolean;
  has_punctuation?: boolean;
  model_chunk_ms?: number;
  accepted_sample_rate_hz?: number;
}

interface LiveSttTranscriptDeltaMessage {
  text?: string;
  audio_offset_sec?: number;
}

interface LiveSttWarningMessage {
  code?: string | number;
  message?: string;
  at_sec?: number;
  behind_sec?: number;
  dropped_sec?: number;
  deadline_sec?: number;
}

interface LiveSttRecycledMessage {
  reason?: string | number;
  gap_sec?: number;
  at_audio_sec?: number;
  warm?: boolean;
}

interface LiveSttFinalMessage {
  text?: string;
  total_audio_sec?: number;
  worker_generations?: number;
}

interface LiveSttTranscriptionEvent {
  event?: 'ready' | 'delta' | 'eou' | 'eob' | 'warning' | 'recycled' | 'final';
  ready?: LiveSttReadyMessage;
  delta?: LiveSttTranscriptDeltaMessage;
  eou?: { at_sec?: number };
  eob?: { at_sec?: number };
  warning?: LiveSttWarningMessage;
  recycled?: LiveSttRecycledMessage;
  final?: LiveSttFinalMessage;
}

interface LiveSttTranscriptionRequest {
  config?: {
    call_id: string;
    encoding: 'AUDIO_ENCODING_LINEAR16' | number;
    sample_rate_hz: number;
    language: string;
    model: string;
    enable_word_timestamps: boolean;
  };
  audio?: Buffer;
}

interface StreamingAsrGrpcClient extends grpc.Client {
  Transcribe(
    metadata?: grpc.Metadata,
  ): grpc.ClientDuplexStream<LiveSttTranscriptionRequest, LiveSttTranscriptionEvent>;
}

type StreamingAsrClientCtor = new (
  address: string,
  credentials: grpc.ChannelCredentials,
  options?: grpc.ChannelOptions,
) => StreamingAsrGrpcClient;

interface LiveSttPackageObject {
  livestt: {
    v1: {
      StreamingASR: StreamingAsrClientCtor & { service: grpc.ServiceDefinition };
    };
  };
}

let cachedPackage: LiveSttPackageObject | null = null;

/**
 * Loads and caches the vendored `livestt.v1` gRPC package definition.
 * Exported so tests can mount a real mock `StreamingASR` server using the exact
 * same vendored `asr.proto`.
 */
export function loadLiveSttGrpcPackage(): LiveSttPackageObject {
  if (cachedPackage) return cachedPackage;
  const packageDefinition = protoLoader.loadSync(ASR_PROTO_PATH, ASR_PROTO_LOADER_OPTIONS);
  cachedPackage = grpc.loadPackageDefinition(packageDefinition) as unknown as LiveSttPackageObject;
  return cachedPackage;
}

/**
 * Strips leaked Nemotron BCP-47 language tags such as `<en-US>` or `<zh-Hans>`
 * from streaming transcript fragments while preserving SentencePiece leading
 * whitespace (the sole word-boundary signal in `asr.proto`) and avoiding both
 * double spaces and fused words.
 *
 * Matches lowercase primary language subtags (`[a-z]{2,3}`) so uppercase tags
 * like `<DIV>` or `<EOU>` are never touched, mirroring `live_stt/models.py`'s
 * `strip_language_tag`.
 */
const NEMOTRON_LANGUAGE_TAG_RE = /(\s*)<[a-z]{2,3}(?:-[A-Za-z0-9]+)*>(\s*)/g;

export function stripLanguageTag(text: string): string {
  if (!text) return '';
  return text.replace(
    NEMOTRON_LANGUAGE_TAG_RE,
    (match: string, before: string, after: string, offset: number, full: string) => {
      const matchEnd = offset + match.length;
      if (before && after) return after;
      if (before && matchEnd < full.length) return before;
      if (before) return '';
      return after;
    },
  );
}

/**
 * Matches a trailing partial BCP-47 language tag prefix (e.g. `" <"`, `" <en"`,
 * `" <en-U"`) at the end of a streaming delta so a Nemotron `<en-US>` tag split
 * across two consecutive deltas is still stripped without injecting spaces or
 * breaking SentencePiece word boundaries.
 */
const TRAILING_PARTIAL_TAG_RE = /(\s*<(?:[a-z]{1,3}(?:-[A-Za-z0-9]{0,8})*)?)$/;

export class LanguageTagStripper {
  private carry = '';

  feed(chunk: string): string {
    if (!chunk) return '';
    const combined = this.carry + chunk;
    this.carry = '';
    const stripped = stripLanguageTag(combined);
    const partialMatch = TRAILING_PARTIAL_TAG_RE.exec(stripped);
    if (partialMatch?.[1]) {
      this.carry = partialMatch[1];
      return stripped.slice(0, stripped.length - partialMatch[1].length);
    }
    return stripped;
  }

  flush(trailing = ''): string {
    const combined = this.carry + trailing;
    this.carry = '';
    return stripLanguageTag(combined);
  }
}

const NOOP_UPSTREAM_STREAM: VoiceUpstreamStream = {
  pushAudio() {},
  stop() {},
  abort() {},
};

function normalizeWireModel(model: string | null | undefined): string {
  const trimmed = (model ?? '').trim();
  if (!trimmed || trimmed === 'default' || trimmed === LIVE_STT_DEFAULT_STT_MODEL_ID) {
    return '';
  }
  return trimmed;
}

function mapGrpcErrorCloseCode(code: number): { code: number; reason: string } {
  if (code === grpc.status.RESOURCE_EXHAUSTED) {
    return { code: VoiceStreamCloseCode.UNAVAILABLE, reason: 'live-stt at capacity' };
  }
  if (code === grpc.status.UNAVAILABLE) {
    return { code: VoiceStreamCloseCode.UNAVAILABLE, reason: 'live-stt unavailable' };
  }
  if (code === grpc.status.INVALID_ARGUMENT) {
    return { code: VoiceStreamCloseCode.UPSTREAM_ERROR, reason: 'live-stt rejected stream config' };
  }
  if (code === grpc.status.DEADLINE_EXCEEDED) {
    return { code: VoiceStreamCloseCode.SESSION_LIMIT, reason: 'live-stt stream limit reached' };
  }
  return { code: VoiceStreamCloseCode.UPSTREAM_ERROR, reason: 'live-stt stream error' };
}

/**
 * Opens a `livestt.v1.StreamingASR/Transcribe` bidirectional gRPC call, sends the
 * initial `StreamConfig`, and relays events to the browser WebSocket callbacks.
 */
export function startLiveSttGrpcStream(options: LiveSttGrpcStreamOptions): VoiceUpstreamStream {
  const parsedTarget = parseLiveSttGrpcHostPort(options.grpcTarget);
  if (!parsedTarget) {
    options.send({
      type: 'warning',
      message: 'Invalid live-stt gRPC target address.',
    });
    options.close(VoiceStreamCloseCode.BAD_REQUEST, 'invalid grpc target');
    return NOOP_UPSTREAM_STREAM;
  }

  const dialAddress = parsedTarget.host.includes(':')
    ? `[${parsedTarget.host}]:${parsedTarget.port}`
    : `${parsedTarget.host}:${parsedTarget.port}`;
  const explicitScheme = extractLiveSttGrpcScheme(options.grpcTarget);
  const useTls =
    options.useTls !== undefined
      ? options.useTls
      : explicitScheme === 'grpcs' || explicitScheme === 'https';

  const trimmedKey = options.apiKey?.trim() ?? '';
  if (!useTls && trimmedKey.length > 0 && !isLocalOrPrivateGrpcHost(parsedTarget.host)) {
    options.logger.warn(
      { useTls: false, hasApiKey: true, localHost: false },
      'refused to send live-stt API key over insecure gRPC to non-local host',
    );
    options.send({
      type: 'warning',
      message:
        'Refusing to send API key over plaintext gRPC to a non-local host. Use a grpcs:// address or https:// provider URL for TLS.',
    });
    options.close(
      VoiceStreamCloseCode.UPSTREAM_ERROR,
      'tls required for non-local grpc api key',
    );
    return NOOP_UPSTREAM_STREAM;
  }

  const { StreamingASR } = loadLiveSttGrpcPackage().livestt.v1;
  const finalizeTimeoutMs = options.finalizeTimeoutMs ?? DEFAULT_GRPC_FINALIZE_TIMEOUT_MS;
  const wireModel = normalizeWireModel(options.model);

  const credentials = options.createChannelCredentials
    ? options.createChannelCredentials(useTls, dialAddress)
    : createLiveSttGrpcChannelCredentials(useTls);
  const client = new StreamingASR(dialAddress, credentials);
  let call: grpc.ClientDuplexStream<LiveSttTranscriptionRequest, LiveSttTranscriptionEvent>;
  if (trimmedKey.length > 0) {
    const metadata = new grpc.Metadata();
    metadata.set('authorization', trimmedKey);
    call = client.Transcribe(metadata);
  } else {
    call = client.Transcribe();
  }

  const tagStripper = new LanguageTagStripper();
  let closed = false;
  let stopping = false;
  let aborted = false;
  let finalSent = false;
  let status: VoiceStreamStatusState = 'idle';
  let finalizeTimer: NodeJS.Timeout | null = null;
  let finalGraceTimer: NodeJS.Timeout | null = null;

  const clearTimers = (): void => {
    if (finalizeTimer !== null) {
      clearTimeout(finalizeTimer);
      finalizeTimer = null;
    }
    if (finalGraceTimer !== null) {
      clearTimeout(finalGraceTimer);
      finalGraceTimer = null;
    }
  };

  const emitStatus = (next: VoiceStreamStatusState): void => {
    if (closed || aborted || status === next) return;
    status = next;
    options.send({ type: 'status', state: next });
  };

  const teardownGrpc = (cancelCall: boolean): void => {
    clearTimers();
    if (cancelCall) {
      try {
        call.cancel();
      } catch {
        // Call already ended or destroyed.
      }
    }
    try {
      client.close();
    } catch {
      // Channel already closed.
    }
  };

  const finishClose = (code: number, reason: string, cancelCall: boolean): void => {
    if (closed) return;
    closed = true;
    teardownGrpc(cancelCall);
    options.close(code, reason);
  };

  call.on('data', (event: LiveSttTranscriptionEvent) => {
    if (closed || aborted || !event) return;

    const kind =
      event.event ??
      (event.ready
        ? 'ready'
        : event.delta
          ? 'delta'
          : event.eou
            ? 'eou'
            : event.eob
              ? 'eob'
              : event.warning
                ? 'warning'
                : event.recycled
                  ? 'recycled'
                  : event.final
                    ? 'final'
                    : undefined);

    switch (kind) {
      case 'ready': {
        const ready = event.ready ?? {};
        const resolvedModel = (ready.model || '').trim() || wireModel || (options.model ?? '');
        options.send({
          type: 'info',
          mode: 'live_stt_grpc',
          model: resolvedModel,
          hasPunctuation: Boolean(ready.has_punctuation),
          supportsTurnDetection: Boolean(ready.supports_turn_detection),
        });
        status = 'idle';
        options.send({ type: 'status', state: 'idle' });
        break;
      }

      case 'delta': {
        const raw = typeof event.delta?.text === 'string' ? event.delta.text : '';
        const cleaned = tagStripper.feed(raw);
        if (cleaned.length > 0) {
          emitStatus('calling');
          // Leading whitespace is preserved verbatim as the sole word-boundary
          // signal (asr.proto); never trim or insert spaces between deltas.
          options.send({ type: 'delta', text: cleaned });
        }
        break;
      }

      case 'eou': {
        const held = tagStripper.flush();
        if (held.length > 0) {
          emitStatus('calling');
          options.send({ type: 'delta', text: held });
        }
        options.send({ type: 'eou' });
        emitStatus('idle');
        break;
      }

      case 'eob':
        // Non-fatal backchannel signal; nothing to relay to dictation clients.
        break;

      case 'warning': {
        const warning = event.warning ?? {};
        options.logger.warn(
          {
            grpcWarningCode: warning.code,
            atSec: warning.at_sec,
            behindSec: warning.behind_sec,
            droppedSec: warning.dropped_sec,
          },
          'live-stt stream warning',
        );
        const message =
          (typeof warning.message === 'string' ? warning.message.trim() : '') ||
          `Live STT warning (${String(warning.code ?? 'unknown')})`;
        options.send({ type: 'warning', message });
        break;
      }

      case 'recycled': {
        // Non-fatal worker rotation (parakeet.cpp#63); log metadata only and keep stream open.
        const recycled = event.recycled ?? {};
        options.logger.info(
          {
            reason: recycled.reason,
            gapSec: recycled.gap_sec,
            atAudioSec: recycled.at_audio_sec,
            warm: Boolean(recycled.warm),
          },
          'live-stt worker recycled',
        );
        break;
      }

      case 'final': {
        const raw = typeof event.final?.text === 'string' ? event.final.text : '';
        const cleaned = tagStripper.flush(raw);
        finalSent = true;
        options.send({ type: 'final', text: cleaned });
        emitStatus('idle');
        if (stopping) {
          if (finalizeTimer !== null) {
            clearTimeout(finalizeTimer);
            finalizeTimer = null;
          }
          // Normally the server ends the RPC immediately after emitting `Final`;
          // bound that grace so a server that omits `call.end()` still closes cleanly.
          if (finalGraceTimer === null) {
            finalGraceTimer = setTimeout(() => {
              finishClose(1000, 'stream finished', true);
            }, FINAL_END_GRACE_MS);
            finalGraceTimer.unref?.();
          }
        }
        break;
      }
    }
  });

  call.on('end', () => {
    if (closed || aborted) {
      teardownGrpc(false);
      return;
    }
    const held = tagStripper.flush();
    if (stopping && !finalSent) {
      finalSent = true;
      options.send({ type: 'final', text: held });
    } else if (held.length > 0) {
      options.send({ type: 'delta', text: held });
    }
    emitStatus('idle');
    finishClose(1000, 'stream finished', false);
  });

  call.on('error', (err: grpc.ServiceError) => {
    // Expected `CANCELLED` when we ourselves cancelled after browser disconnect
    // or finalize timeout — never surface as a warning or error log.
    if (aborted || closed) {
      teardownGrpc(false);
      return;
    }
    const grpcCode = typeof err.code === 'number' ? err.code : grpc.status.UNKNOWN;
    const detail = (err.details || err.message || 'Live STT gRPC stream error').trim();
    options.logger.warn({ grpcCode }, 'live-stt gRPC stream error');
    options.send({ type: 'warning', message: detail });
    emitStatus('idle');
    const mapped = mapGrpcErrorCloseCode(grpcCode);
    finishClose(mapped.code, mapped.reason, false);
  });

  // `StreamConfig` MUST be the first message on the stream (asr.proto).
  try {
    call.write({
      config: {
        call_id: crypto.randomUUID(),
        encoding: 'AUDIO_ENCODING_LINEAR16',
        sample_rate_hz: VOICE_STREAM_SAMPLE_RATE_HZ,
        language: options.language ?? '',
        model: wireModel,
        enable_word_timestamps: false,
      },
    });
  } catch {
    // Error listener above handles channel failure; fail safe if write throws synchronously.
    if (!closed && !aborted) {
      options.send({ type: 'warning', message: 'Failed to initialize live-stt gRPC stream.' });
      finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'live-stt init failed', true);
    }
  }

  return {
    pushAudio(chunk: Buffer): void {
      if (closed || stopping || aborted || chunk.length === 0) return;
      if (status === 'idle') {
        emitStatus('buffering');
      }
      try {
        call.write({ audio: chunk });
      } catch {
        // Stream closing/errored; handled by 'error'/'end' listeners.
      }
    },

    stop(): void {
      if (closed || stopping || aborted) return;
      stopping = true;
      try {
        call.end();
      } catch {
        // Already ended.
      }
      finalizeTimer = setTimeout(() => {
        if (closed || aborted) return;
        aborted = true;
        options.logger.warn({ finalizeTimeoutMs }, 'live-stt gRPC finalize timed out');
        options.send({
          type: 'warning',
          message: 'Timed out waiting for final transcript from live-stt.',
        });
        finishClose(VoiceStreamCloseCode.UPSTREAM_ERROR, 'finalize timeout', true);
      }, finalizeTimeoutMs);
      finalizeTimer.unref?.();
    },

    abort(): void {
      if (aborted) return;
      aborted = true;
      closed = true;
      teardownGrpc(true);
    },
  };
}
