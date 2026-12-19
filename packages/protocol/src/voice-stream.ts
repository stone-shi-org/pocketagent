import { z } from 'zod';

/**
 * PA-317: Browser <-> PocketAgent WebSocket protocol for `GET /api/voice/stream`.
 *
 * Keeps the browser audio hop lean (raw little-endian 16 kHz mono PCM16 binary
 * frames, no base64 inflation, bounded per frame) while PocketAgent bridges in
 * real time to whichever streaming transport the selected STT model supports
 * (`live-stt` gRPC `StreamingASR/Transcribe` or OpenAI `/v1/realtime`), so
 * browsers never need gRPC-Web or upstream API keys.
 *
 * Dedicated route/protocol rather than extending `/api/ws` (same separation as
 * `/api/browser/:id/ws`): leaves `PROTOCOL_VERSION` untouched and gives voice
 * streaming its own auth and frame-size boundaries.
 */

/** Expected PCM sample rate for binary frames on `/api/voice/stream`. */
export const VOICE_STREAM_SAMPLE_RATE_HZ = 16_000;

/** 16-bit signed little-endian mono PCM samples (2 bytes per sample). */
export const VOICE_STREAM_BYTES_PER_SAMPLE = 2;

/**
 * Maximum raw PCM16 binary frame size accepted from the browser (64 KiB =
 * 2 seconds of 16 kHz mono PCM16, well above typical 20–250 ms mic chunks).
 */
export const VOICE_STREAM_MAX_FRAME_BYTES = 64 * 1024;

/** Maximum byte size of a text JSON control frame from the browser. */
export const VOICE_STREAM_MAX_CONTROL_BYTES = 4 * 1024;

/**
 * Application-defined WebSocket close codes (4000–4999) for `/api/voice/stream`.
 * Shared between server and browser so the client can distinguish permanent
 * configuration conditions (e.g. `BATCH_ONLY` -> fall back to `POST /api/voice/transcribe`
 * VAD chunking) from transient upstream errors.
 */
export const VoiceStreamCloseCode = {
  BAD_REQUEST: 4400,
  FORBIDDEN: 4403,
  NOT_CONFIGURED: 4404,
  IDLE_TIMEOUT: 4408,
  SESSION_LIMIT: 4410,
  BATCH_ONLY: 4415,
  RATE_LIMITED: 4429,
  UPSTREAM_ERROR: 4502,
  UNAVAILABLE: 4503,
} as const;
export type VoiceStreamCloseCodeValue =
  (typeof VoiceStreamCloseCode)[keyof typeof VoiceStreamCloseCode];

/** Which STT configuration pointer `GET /api/voice/stream` resolves. */
export const VoiceStreamTarget = z.enum(['note', 'voice']);
export type VoiceStreamTarget = z.infer<typeof VoiceStreamTarget>;

/** Streaming transports bridged by `GET /api/voice/stream` (excludes `'batch'`). */
export const VoiceStreamMode = z.enum(['live_stt_grpc', 'openai_realtime']);
export type VoiceStreamMode = z.infer<typeof VoiceStreamMode>;

/** Connection activity state reported to the UI indicator. */
export const VoiceStreamStatusState = z.enum(['idle', 'buffering', 'calling']);
export type VoiceStreamStatusState = z.infer<typeof VoiceStreamStatusState>;

/**
 * Query parameters accepted by `GET /api/voice/stream`.
 *
 * `language` intentionally distinguishes omitted (`undefined` -> inherit Settings
 * default for `target=note`) from explicit empty string (`""` -> override
 * Settings default to auto-detect), matching `my-meeting-notes`.
 */
export const VoiceStreamQuery = z.object({
  target: VoiceStreamTarget.optional(),
  modelId: z.string().trim().max(200).optional(),
  language: z
    .string()
    .trim()
    .max(35)
    .regex(/^(?:[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{1,8})*)?$/, {
      message:
        'Language must be an ISO-639-1 / BCP-47 tag (e.g. "en", "en-US", "zh-CN") or empty for auto-detect.',
    })
    .optional(),
});
export type VoiceStreamQuery = z.infer<typeof VoiceStreamQuery>;

// ---------------------------------------------------------------------------
// Client -> Server (JSON text control frames; audio travels as raw binary)
// ---------------------------------------------------------------------------

/**
 * Triggers a clean upstream half-close (`call.end()` on gRPC or final
 * `input_audio_buffer.commit` on `/v1/realtime`) so trailing words are flushed
 * before the socket closes.
 */
export const VoiceStreamStopMessage = z.object({
  type: z.literal('stop'),
});
export type VoiceStreamStopMessage = z.infer<typeof VoiceStreamStopMessage>;

export const VoiceStreamClientMessage = z.discriminatedUnion('type', [
  VoiceStreamStopMessage,
]);
export type VoiceStreamClientMessage = z.infer<typeof VoiceStreamClientMessage>;

// ---------------------------------------------------------------------------
// Server -> Client (JSON text frames)
// ---------------------------------------------------------------------------

/** Sent once the upstream streaming session is ready, reporting negotiated capabilities. */
export const VoiceStreamInfoMessage = z.object({
  type: z.literal('info'),
  mode: VoiceStreamMode,
  model: z.string(),
  hasPunctuation: z.boolean().optional(),
  supportsTurnDetection: z.boolean().optional(),
});
export type VoiceStreamInfoMessage = z.infer<typeof VoiceStreamInfoMessage>;

/**
 * Append-only committed text fragment (e.g. `live-stt` `TranscriptDelta`).
 * Preserves leading whitespace verbatim — the leading space is the sole
 * word-boundary signal; clients MUST concatenate fragments with no extra space.
 */
export const VoiceStreamDeltaMessage = z.object({
  type: z.literal('delta'),
  text: z.string(),
});
export type VoiceStreamDeltaMessage = z.infer<typeof VoiceStreamDeltaMessage>;

/** Unstable in-progress preview emitted before commit (e.g. `/v1/realtime` `.delta`). */
export const VoiceStreamPartialMessage = z.object({
  type: z.literal('partial'),
  text: z.string(),
});
export type VoiceStreamPartialMessage = z.infer<typeof VoiceStreamPartialMessage>;

/** Finalized utterance segment (e.g. `/v1/realtime` `.completed`). */
export const VoiceStreamCommitMessage = z.object({
  type: z.literal('commit'),
  text: z.string(),
});
export type VoiceStreamCommitMessage = z.infer<typeof VoiceStreamCommitMessage>;

/** End-of-utterance boundary when the model supports turn detection (`<EOU>`). */
export const VoiceStreamEouMessage = z.object({
  type: z.literal('eou'),
});
export type VoiceStreamEouMessage = z.infer<typeof VoiceStreamEouMessage>;

/** Best-effort stream activity state for the dictation indicator. */
export const VoiceStreamStatusMessage = z.object({
  type: z.literal('status'),
  state: VoiceStreamStatusState,
});
export type VoiceStreamStatusMessage = z.infer<typeof VoiceStreamStatusMessage>;

/**
 * Non-fatal upstream warning or session-ending init error (e.g. unsupported
 * language, batch-only model, or capacity limit).
 */
export const VoiceStreamWarningMessage = z.object({
  type: z.literal('warning'),
  message: z.string(),
});
export type VoiceStreamWarningMessage = z.infer<typeof VoiceStreamWarningMessage>;

/** Trailing text flushed on clean half-close before the socket closes. */
export const VoiceStreamFinalMessage = z.object({
  type: z.literal('final'),
  text: z.string(),
});
export type VoiceStreamFinalMessage = z.infer<typeof VoiceStreamFinalMessage>;

export const VoiceStreamServerMessage = z.discriminatedUnion('type', [
  VoiceStreamInfoMessage,
  VoiceStreamDeltaMessage,
  VoiceStreamPartialMessage,
  VoiceStreamCommitMessage,
  VoiceStreamEouMessage,
  VoiceStreamStatusMessage,
  VoiceStreamWarningMessage,
  VoiceStreamFinalMessage,
]);
export type VoiceStreamServerMessage = z.infer<typeof VoiceStreamServerMessage>;

/** Parse an untrusted client control frame. Returns `null` instead of throwing. */
export function parseVoiceStreamClientMessage(raw: unknown): VoiceStreamClientMessage | null {
  const result = VoiceStreamClientMessage.safeParse(raw);
  return result.success ? result.data : null;
}

/** Parse a server frame. Returns `null` instead of throwing. */
export function parseVoiceStreamServerMessage(raw: unknown): VoiceStreamServerMessage | null {
  const result = VoiceStreamServerMessage.safeParse(raw);
  return result.success ? result.data : null;
}
