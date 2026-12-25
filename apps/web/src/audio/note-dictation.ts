import {
  NOTE_DICTATION_VAD_OPTIONS,
  VOICE_STREAM_MAX_FRAME_BYTES,
  VOICE_STREAM_SAMPLE_RATE_HZ,
  VoiceStreamCloseCode,
  effectiveSttStreamingMode,
  parseVoiceStreamServerMessage,
  plannerModelHasCapability,
  type PlannerModel,
  type PlannerSettingsDto,
  type SettingsResponse,
  type SttStreamingMode,
  type VadOptions,
  type VoiceStreamStatusState,
  type VoiceTranscribeRequest,
  type VoiceTranscribeResponse,
} from '@pocketagent/protocol';
import { getVoiceMicDeviceIdPref } from '../agent/voice-prefs.js';
import { hostUrl, type HostEndpoint } from '../api/host.js';
import {
  acquireNativeAudioSession,
  ensureAudioWorkletModule,
  getSharedAudioContext,
  unlockAudioContext,
} from './audio-context.js';
import type { RecordedUtterance } from './capture.js';
import { LiveListenController, type LiveListenOptions } from './live-listen.js';
import { floatTo16BitPcm } from './pcm.js';
import { SampleBatcher, StreamingResampler } from './pcm-stream.js';
import { judgeDictationUtterance } from './utterance-harness.js';
import { rms } from './vad.js';

/**
 * PA-318 (Epic PA-315 Phase 2): Unified client dictation controller for the
 * Markdown note editor.
 *
 * Automatically dispatches between:
 * - Streaming (`live_stt_grpc` / `openai_realtime`): captures mic audio via the
 *   shared `AudioContext` + `pcm-capture-processor` worklet (with WebKit
 *   silent-gain pull path), resamples any native browser sample rate (44.1 / 48 kHz)
 *   to 16 kHz mono PCM16 in 250 ms (4,000-sample) frames, and streams raw binary
 *   PCM16 over `WS /api/voice/stream?target=note&...`.
 * - Batch-VAD fallback (`batch`): reuses `LiveListenController` + `SpeechEndpointer`
 *   with dictation-friendly soft/hard chunk limits (12s soft dip / 15s hard cap),
 *   strict sequential `seq = 0, 1, 2...` commit ordering so out-of-order HTTP
 *   responses never scramble paragraphs, a prose-safe utterance filter, and an
 *   optional Whisper continuity `prompt` hint.
 *
 * Epic PA-315 invariant: audio bytes, raw transcripts, and continuity hints stay
 * strictly in memory and are never written to disk, localStorage, or console logs.
 */

/** 250 ms at 16 kHz mono = 4,000 samples (8,000 bytes PCM16). */
export const NOTE_DICTATION_FRAME_SAMPLES = 4_000;

/** Default bounded wait for `{ type: 'final' }` (or in-flight batch chunks) on `stop()`. */
export const NOTE_DICTATION_FINALIZE_TIMEOUT_MS = 3_000;

/** Max PCM16 frames buffered while the WebSocket is still `CONNECTING` (~2 s). */
const MAX_PRE_OPEN_FRAMES = 8;

/** Max characters for the Whisper continuity `prompt` hint (well under 224 tokens & server 500-char cap). */
const MAX_PROMPT_HINT_CHARS = 240;

export type NoteDictationTransportLabel = 'Live Stream' | 'Realtime' | 'VAD';

export type NoteDictationStatus =
  | VoiceStreamStatusState
  | 'connecting'
  | 'stopping'
  | 'stopped';

export interface NoteDictationInfo {
  mode: SttStreamingMode;
  model: string;
  hasPunctuation?: boolean;
  supportsTurnDetection?: boolean;
}

export interface ResolvedNoteDictationConfig {
  available: boolean;
  /** Catalog model row ID (`PlannerModel.id`), or `null` for legacy `liveSttUrl`. */
  modelRowId: string | null;
  /** Display label shown in the toolbar status strip. */
  modelLabel: string;
  /** Upstream model ID string when known. */
  upstreamModelId: string | null;
  /** Effective transport mode (`'live_stt_grpc' | 'openai_realtime' | 'batch'`). */
  mode: SttStreamingMode;
  /** Compact transport pill label (`'Live Stream' | 'Realtime' | 'VAD'`). */
  transportLabel: NoteDictationTransportLabel;
  /** True when the effective STT model advertises multilingual language switching. */
  multilingual: boolean;
  /** Whether the effective model produces punctuation natively (`null` if unknown). */
  hasPunctuation: boolean | null;
  /** Configured default language from Settings (`''` = auto-detect). */
  defaultLanguage: string;
}

export function transportLabelForMode(mode: SttStreamingMode): NoteDictationTransportLabel {
  if (mode === 'live_stt_grpc') return 'Live Stream';
  if (mode === 'openai_realtime') return 'Realtime';
  return 'VAD';
}

/**
 * Resolves the effective note-dictation STT configuration from PA-316's
 * `PlannerSettingsDto`, model catalog, and optional legacy `liveSttUrl` setting,
 * mirroring the server's `resolveNoteDictationSttTarget` precedence:
 * 1. Explicit `noteDictationSttModelId` (must have `stt` capability).
 * 2. Fallback to `voiceSttModelId` (must have `stt` capability).
 * 3. Legacy `liveSttUrl` (only when `voiceTtsModelId` isn't exclusively configured).
 */
export function resolveNoteDictationConfig(
  plannerSettings:
    | Pick<
        PlannerSettingsDto,
        'noteDictationSttModelId' | 'noteDictationLanguage' | 'voiceSttModelId' | 'voiceTtsModelId'
      >
    | null
    | undefined,
  models: readonly PlannerModel[] | null | undefined,
  runtimeSettings?: Pick<SettingsResponse['settings'], 'liveSttUrl' | 'liveSttModel'> | null,
): ResolvedNoteDictationConfig {
  const defaultLanguage = plannerSettings?.noteDictationLanguage?.trim() ?? '';
  const findSttModel = (rowId: string | null | undefined): PlannerModel | null => {
    const trimmed = rowId?.trim() ?? '';
    if (!trimmed || !models) return null;
    const hit = models.find((m) => m.id === trimmed);
    return hit && plannerModelHasCapability(hit, 'stt') ? hit : null;
  };

  const explicitModel = findSttModel(plannerSettings?.noteDictationSttModelId);
  const voiceModel = findSttModel(plannerSettings?.voiceSttModelId);
  const effectiveModel = explicitModel ?? voiceModel;

  if (effectiveModel) {
    const mode = effectiveSttStreamingMode(effectiveModel.sttStreamingMode);
    return {
      available: true,
      modelRowId: effectiveModel.id,
      modelLabel: effectiveModel.label?.trim() || effectiveModel.modelId,
      upstreamModelId: effectiveModel.modelId,
      mode,
      transportLabel: transportLabelForMode(mode),
      multilingual: effectiveModel.sttMultilingual === true,
      hasPunctuation: effectiveModel.sttHasPunctuation ?? null,
      defaultLanguage,
    };
  }

  // Fallback when catalog model IDs exist in settings before the models list has
  // resolved (or when a host still runs legacy `liveSttUrl`).
  const legacyUrl = runtimeSettings?.liveSttUrl?.trim() ?? '';
  if (legacyUrl && !plannerSettings?.voiceTtsModelId) {
    const legacyModel = runtimeSettings?.liveSttModel?.trim() || null;
    return {
      available: true,
      modelRowId: null,
      modelLabel: legacyModel ?? 'Voice STT',
      upstreamModelId: legacyModel,
      mode: 'batch',
      transportLabel: 'VAD',
      multilingual: false,
      hasPunctuation: null,
      defaultLanguage,
    };
  }

  return {
    available: false,
    modelRowId: null,
    modelLabel: '',
    upstreamModelId: null,
    mode: 'batch',
    transportLabel: 'VAD',
    multilingual: false,
    hasPunctuation: null,
    defaultLanguage,
  };
}

/**
 * Builds the relative WebSocket URL for `GET /api/voice/stream` on `endpoint`
 * (works identically standalone and behind Hub `/h/<hostId>/api/voice/stream`).
 *
 * Preserves the distinction between `language === undefined` (inherit Settings
 * default) and `language === ''` (explicit auto-detect override).
 */
export function buildVoiceStreamUrl(
  endpoint: HostEndpoint,
  params: { target?: 'note' | 'voice'; modelId?: string; language?: string } = {},
): string {
  const qs = new URLSearchParams();
  qs.set('target', params.target ?? 'note');
  if (params.modelId && params.modelId.trim().length > 0) {
    qs.set('modelId', params.modelId.trim());
  }
  if (params.language !== undefined) {
    qs.set('language', params.language.trim());
  }
  return hostUrl(endpoint, `/api/voice/stream?${qs.toString()}`);
}

/**
 * Builds a compact Whisper continuity `prompt` hint combining the active note's
 * title and the recent dictated/context tail (capped to stay well inside
 * Whisper's prompt window). Pure and strictly in-memory.
 */
export function buildDictationPromptHint(
  noteTitle: string | null | undefined,
  recentTail: string | null | undefined,
  maxChars = MAX_PROMPT_HINT_CHARS,
): string | undefined {
  const title = (noteTitle ?? '').replace(/\.md$/i, '').replace(/\s+/g, ' ').trim();
  const tail = (recentTail ?? '').replace(/\s+/g, ' ').trim();
  if (!title && !tail) return undefined;

  const limit = Math.max(32, maxChars);
  if (!tail) {
    return title.slice(0, limit).trim() || undefined;
  }

  const prefix = title ? `${title.slice(0, 60)}: ` : '';
  const tailBudget = Math.max(0, limit - prefix.length);
  if (tailBudget === 0) return title.slice(0, limit).trim() || undefined;

  let clippedTail = tail;
  if (clippedTail.length > tailBudget) {
    const raw = clippedTail.slice(clippedTail.length - tailBudget);
    const firstSpace = raw.indexOf(' ');
    clippedTail =
      firstSpace > 0 && firstSpace < raw.length - 8 ? raw.slice(firstSpace + 1).trim() : raw.trim();
  }
  const combined = `${prefix}${clippedTail}`.trim();
  return combined.length > 0 ? combined : undefined;
}

export interface LiveListenControllerLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  flush?: () => boolean;
  setMuted?: (muted: boolean) => void;
}

export type BatchTranscribeFn = (
  audio: VoiceTranscribeRequest['audio'],
  opts?: Pick<VoiceTranscribeRequest, 'target' | 'language' | 'prompt'>,
) => Promise<VoiceTranscribeResponse>;

export interface NoteDictationOptions {
  /** Effective transport mode (`'live_stt_grpc' | 'openai_realtime' | 'batch'`). */
  mode: SttStreamingMode;
  /** Host endpoint for standalone or Hub-prefixed `/api/voice/stream` WebSockets. */
  endpoint: HostEndpoint;
  /** Optional model row ID or upstream model ID override (for WS query / info). */
  modelId?: string;
  /**
   * Optional language hint:
   * - `undefined`: inherit `noteDictationLanguage` from server Settings
   * - `''`: explicit auto-detect
   * - BCP-47 / ISO-639-1 tag: explicit language
   */
  language?: string;
  /** Specific microphone device ID (falls back to stored pref / system default). */
  deviceId?: string;
  /** Optional AudioContext to reuse (defaults to `getSharedAudioContext()`). */
  context?: AudioContext;
  /** Batch transcription callback (`POST /api/voice/transcribe`), required for `batch` and `BATCH_ONLY` fallback. */
  transcribeBatch?: BatchTranscribeFn;
  /** Optional active note title used to build Whisper continuity prompts in batch mode. */
  noteTitle?: string;
  /** Optional callback returning recent note text immediately before the dictation anchor for Whisper prompt hints. */
  getContextTail?: () => string;
  /** Optional VAD option overrides for batch mode (defaults to `NOTE_DICTATION_VAD_OPTIONS`). */
  vad?: Partial<VadOptions>;
  /** Bounded wait (ms) for `{ type: 'final' }` or pending batch commits on `stop()`. */
  finalizeTimeoutMs?: number;
  /** Test seam for injecting a custom `WebSocket` factory. */
  createSocket?: (url: string) => WebSocket;
  /** Test seam for injecting a custom `LiveListenController` factory in batch mode. */
  createLiveListen?: (opts: LiveListenOptions) => LiveListenControllerLike;
  /** Called when streaming server sends `info` or when transport falls back to `batch`. */
  onInfo?: (info: NoteDictationInfo) => void;
  /** Append-only committed text fragment (`live_stt_grpc` delta / final tail — zero separator). */
  onDelta?: (text: string) => void;
  /** Unstable inline preview (`openai_realtime` partial — cleared on commit). */
  onPartial?: (text: string) => void;
  /** Finalized utterance segment (`openai_realtime` commit or `batch` VAD chunk — merge with smart spacing). */
  onCommit?: (text: string) => void;
  /** End-of-utterance marker emitted by models with turn detection. */
  onEou?: () => void;
  /** Connection / capture activity state for the dictation indicator. */
  onStatus?: (status: NoteDictationStatus) => void;
  /** Per-frame RMS mic energy level (0..1) for the live level meter. */
  onLevel?: (level: number) => void;
  /** Non-fatal server or chunk warning (e.g. unsupported language, capacity 503, falling behind). */
  onWarning?: (message: string) => void;
  /** Fatal error that ended dictation (e.g. mic permission denied, mic disconnected, socket error). */
  onError?: (message: string) => void;
  /** Fired exactly once when the dictation session finishes (clean stop or error teardown). */
  onEnded?: (reason?: string) => void;
}

export class NoteDictationError extends Error {
  override readonly name = 'NoteDictationError';
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;

interface BatchQueueEntry {
  text: string | null;
  warning?: string;
}

export class NoteDictationController {
  private activeMode: SttStreamingMode;
  private status: NoteDictationStatus = 'stopped';
  private started = false;
  private stopping = false;
  private ended = false;
  private muted = false;
  private stopPromise: Promise<void> | null = null;

  // Streaming path resources
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private silentGain: GainNode | null = null;
  private resampler: StreamingResampler | null = null;
  private batcher: SampleBatcher | null = null;
  private socket: WebSocket | null = null;
  private preOpenFrames: ArrayBuffer[] = [];
  private negotiatedMode: 'live_stt_grpc' | 'openai_realtime' | null = null;
  private lastWarning: string | null = null;
  private stopFinalResolver: (() => void) | null = null;

  // Batch-VAD path resources
  private liveListen: LiveListenControllerLike | null = null;
  private nextSeq = 0;
  private nextCommitSeq = 0;
  private readonly completedBatch = new Map<number, BatchQueueEntry>();
  private inFlightBatch = 0;
  private readonly pendingBatchPromises = new Set<Promise<void>>();
  private batchSpeaking = false;
  private recentDictatedTail = '';

  constructor(private readonly opts: NoteDictationOptions) {
    this.activeMode = opts.mode;
  }

  static isSupported(): boolean {
    return LiveListenController.isSupported();
  }

  get mode(): SttStreamingMode {
    return this.activeMode;
  }

  isActive(): boolean {
    return this.started && !this.ended;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    const next = Boolean(muted);
    if (this.muted === next) return;
    this.muted = next;
    this.liveListen?.setMuted?.(next);
    if (next) {
      this.opts.onLevel?.(0);
    }
  }

  private releaseNativeAudio: (() => void) | null = null;

  async start(): Promise<void> {
    if (this.started) {
      throw new NoteDictationError('Dictation session has already been started.');
    }
    this.started = true;
    this.ended = false;
    this.stopping = false;
    this.lastWarning = null;
    this.releaseNativeAudio?.();
    this.releaseNativeAudio = acquireNativeAudioSession();

    try {
      if (this.activeMode === 'batch') {
        await this.startBatch();
      } else {
        await this.startStreaming();
      }
    } catch (err) {
      this.releaseNativeAudio?.();
      this.releaseNativeAudio = null;
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (!this.started || this.ended) return;
    if (this.stopPromise) return this.stopPromise;

    this.stopping = true;
    this.setStatus('stopping');

    this.stopPromise =
      this.activeMode === 'batch' ? this.stopBatch() : this.stopStreaming();
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  // ---- Streaming path (`live_stt_grpc` | `openai_realtime`) -----------------

  private async startStreaming(): Promise<void> {
    if (!this.opts.createSocket && typeof WebSocket === 'undefined') {
      this.failBeforeReady('WebSocket is not supported in this browser.');
    }
    if (!NoteDictationController.isSupported()) {
      this.failBeforeReady('Voice capture is not supported in this browser.');
    }

    this.setStatus('connecting');

    try {
      await this.startMicCapture();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Microphone access denied.';
      this.cleanupAudioGraph();
      this.finishEnded('mic_error', msg);
      throw err instanceof NoteDictationError ? err : new NoteDictationError(msg);
    }

    const url = buildVoiceStreamUrl(this.opts.endpoint, {
      target: 'note',
      ...(this.opts.modelId ? { modelId: this.opts.modelId } : {}),
      ...(this.opts.language !== undefined ? { language: this.opts.language } : {}),
    });

    const ws = this.opts.createSocket ? this.opts.createSocket(url) : new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.socket = ws;
    this.preOpenFrames = [];
    this.negotiatedMode =
      this.activeMode === 'live_stt_grpc' || this.activeMode === 'openai_realtime'
        ? this.activeMode
        : 'live_stt_grpc';

    ws.onopen = () => {
      if (this.socket !== ws || this.ended) return;
      for (const frame of this.preOpenFrames) {
        this.sendBinaryFrame(ws, frame);
      }
      this.preOpenFrames = [];
      if (!this.stopping && this.status === 'connecting') {
        this.setStatus('idle');
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      if (this.socket !== ws || this.ended) return;
      if (typeof event.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      const msg = parseVoiceStreamServerMessage(parsed);
      if (!msg) return;

      switch (msg.type) {
        case 'info':
          this.negotiatedMode = msg.mode;
          this.activeMode = msg.mode;
          this.opts.onInfo?.({
            mode: msg.mode,
            model: msg.model,
            ...(msg.hasPunctuation !== undefined ? { hasPunctuation: msg.hasPunctuation } : {}),
            ...(msg.supportsTurnDetection !== undefined
              ? { supportsTurnDetection: msg.supportsTurnDetection }
              : {}),
          });
          break;
        case 'delta':
          if (msg.text.length > 0) {
            this.opts.onDelta?.(msg.text);
          }
          break;
        case 'partial':
          this.opts.onPartial?.(msg.text);
          break;
        case 'commit':
          if (msg.text.length > 0) {
            this.opts.onCommit?.(msg.text);
          }
          break;
        case 'eou':
          this.opts.onEou?.();
          break;
        case 'status':
          if (!this.stopping) {
            this.setStatus(msg.state);
          }
          break;
        case 'warning':
          this.lastWarning = msg.message;
          this.opts.onWarning?.(msg.message);
          break;
        case 'final':
          if (msg.text.length > 0) {
            if (this.negotiatedMode === 'openai_realtime') {
              this.opts.onCommit?.(msg.text);
            } else {
              this.opts.onDelta?.(msg.text);
            }
          }
          this.resolveStopFinal();
          break;
      }
    };

    ws.onerror = () => {
      if (this.socket !== ws || this.ended || this.stopping) return;
      // Wait for `onclose` to deliver the close code / warning, which always
      // follows `onerror` per the WebSocket spec; record a fallback error in
      // case a mock emits only `error`.
      if (!this.lastWarning) {
        this.lastWarning = 'Voice stream connection error.';
      }
    };

    ws.onclose = (event: CloseEvent) => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.preOpenFrames = [];
      this.resolveStopFinal();

      if (this.ended) return;

      // Server signalled that the resolved STT model is batch-only: fall back
      // smoothly to batch-VAD capture when a batch transcriber is available.
      if (
        !this.stopping &&
        event.code === VoiceStreamCloseCode.BATCH_ONLY &&
        this.opts.transcribeBatch
      ) {
        this.cleanupAudioGraph();
        this.activeMode = 'batch';
        this.negotiatedMode = null;
        this.opts.onInfo?.({ mode: 'batch', model: this.opts.modelId ?? '' });
        void this.startBatch().catch((err: unknown) => {
          const message =
            err instanceof Error ? err.message : 'Could not start batch dictation fallback.';
          this.finishEnded('batch_fallback_error', message);
        });
        return;
      }

      this.cleanupAudioGraph();
      if (this.stopping) {
        this.finishEnded('stopped');
        return;
      }

      const isNormalClose = event.code === 1000 || event.code === 1001;
      const errMessage = isNormalClose
        ? undefined
        : this.lastWarning ||
          (event.reason?.trim() ? event.reason.trim() : `Voice stream closed (${event.code}).`);
      this.finishEnded(isNormalClose ? 'closed' : 'stream_error', errMessage);
    };
  }

  private async startMicCapture(): Promise<void> {
    const chosenDeviceId = this.opts.deviceId ?? getVoiceMicDeviceIdPref();
    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      channelCount: 1,
      ...(chosenDeviceId ? { deviceId: { exact: chosenDeviceId } } : {}),
    };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    } catch (err) {
      if (chosenDeviceId) {
        try {
          this.stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, channelCount: 1 },
          });
        } catch {
          throw new NoteDictationError(
            err instanceof Error
              ? `Microphone access denied: ${err.message}`
              : 'Microphone access denied.',
          );
        }
      } else {
        throw new NoteDictationError(
          err instanceof Error
            ? `Microphone access denied: ${err.message}`
            : 'Microphone access denied.',
        );
      }
    }

    for (const track of this.stream.getTracks()) {
      track.onended = () => {
        if (this.ended || this.stopping) return;
        this.handleMidSessionMicEnded();
      };
    }

    this.context = this.opts.context ?? getSharedAudioContext();
    if (this.context.state === 'suspended') {
      await unlockAudioContext(this.context);
    }

    const workletUrl =
      typeof window !== 'undefined'
        ? new URL('/pcm-worklet-processor.js', window.location.href).href
        : '/pcm-worklet-processor.js';
    await ensureAudioWorkletModule(this.context, workletUrl);

    this.resampler = new StreamingResampler(
      this.context.sampleRate,
      VOICE_STREAM_SAMPLE_RATE_HZ,
    );
    this.batcher = new SampleBatcher(NOTE_DICTATION_FRAME_SAMPLES);

    this.source = this.context.createMediaStreamSource(this.stream);
    this.workletNode = new AudioWorkletNode(this.context, 'pcm-capture-processor');
    this.workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (event.data instanceof Float32Array) {
        this.onStreamingAudioFrame(event.data);
      }
    };
    this.source.connect(this.workletNode);

    // iOS Safari / WebKit: AudioWorkletProcessor.process() only runs when the
    // node graph connects through to `destination`. A muted GainNode completes
    // the pull path without echoing mic audio back through speakers.
    this.silentGain = this.context.createGain();
    this.silentGain.gain.setValueAtTime(0, this.context.currentTime);
    this.workletNode.connect(this.silentGain);
    this.silentGain.connect(this.context.destination);
  }

  private onStreamingAudioFrame(frame: Float32Array): void {
    if (this.ended || this.stopping || this.muted) return;
    const energy = rms(frame);
    this.opts.onLevel?.(energy);

    if (!this.resampler || !this.batcher) return;
    const resampled = this.resampler.push(frame);
    if (resampled.length === 0) return;
    const pcm16 = floatTo16BitPcm(resampled);
    const batch = this.batcher.push(pcm16);
    if (!batch) return;
    this.enqueueOrSendPcm16(batch);
  }

  private enqueueOrSendPcm16(pcm16: Int16Array): void {
    const ws = this.socket;
    if (!ws || this.ended) return;

    const maxSamplesPerFrame = Math.floor(VOICE_STREAM_MAX_FRAME_BYTES / 2);
    for (let offset = 0; offset < pcm16.length; offset += maxSamplesPerFrame) {
      const slice = pcm16.subarray(offset, Math.min(offset + maxSamplesPerFrame, pcm16.length));
      const copy = new Uint8Array(slice.byteLength);
      copy.set(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
      const buffer: ArrayBuffer = copy.buffer;
      if (ws.readyState === WS_OPEN) {
        this.sendBinaryFrame(ws, buffer);
      } else if (ws.readyState === WS_CONNECTING) {
        if (this.preOpenFrames.length >= MAX_PRE_OPEN_FRAMES) {
          this.preOpenFrames.shift();
        }
        this.preOpenFrames.push(buffer);
      }
    }
  }

  private sendBinaryFrame(ws: WebSocket, buffer: ArrayBuffer): void {
    if (ws.readyState !== WS_OPEN) return;
    try {
      ws.send(buffer);
    } catch {
      // Socket closed mid-send; `onclose` handles teardown.
    }
  }

  private handleMidSessionMicEnded(): void {
    this.stopping = true;
    this.cleanupAudioGraph();
    const ws = this.socket;
    if (ws && (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING)) {
      this.socket = null;
      try {
        ws.close(1000, 'microphone disconnected');
      } catch {
        // Ignore close errors.
      }
    }
    this.finishEnded('mic_disconnected', 'Microphone was disconnected.');
  }

  private async stopStreaming(): Promise<void> {
    // 1. Stop capturing new mic frames immediately and flush any remainder.
    const remainder = this.batcher?.flush() ?? null;
    this.cleanupAudioGraph();

    const ws = this.socket;
    if (ws && ws.readyState === WS_OPEN) {
      if (remainder && remainder.length > 0) {
        this.enqueueOrSendPcm16(remainder);
      }
      try {
        ws.send(JSON.stringify({ type: 'stop' }));
      } catch {
        // Ignore if socket closed simultaneously.
      }
      await this.waitForStopFinal();
    }

    const closingWs = this.socket;
    if (closingWs) {
      this.socket = null;
      if (closingWs.readyState === WS_OPEN || closingWs.readyState === WS_CONNECTING) {
        try {
          closingWs.close(1000, 'dictation stopped');
        } catch {
          // Ignore close errors.
        }
      }
    }

    this.preOpenFrames = [];
    this.finishEnded('stopped');
  }

  private waitForStopFinal(): Promise<void> {
    const timeoutMs = this.opts.finalizeTimeoutMs ?? NOTE_DICTATION_FINALIZE_TIMEOUT_MS;
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.stopFinalResolver === done) {
          this.stopFinalResolver = null;
        }
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.stopFinalResolver = done;
    });
  }

  private resolveStopFinal(): void {
    const resolver = this.stopFinalResolver;
    this.stopFinalResolver = null;
    resolver?.();
  }

  private cleanupAudioGraph(): void {
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.port.close();
        this.workletNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.workletNode = null;
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // Ignore.
      }
      this.silentGain = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // Ignore.
      }
      this.source = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.onended = null;
        try {
          track.stop();
        } catch {
          // Ignore.
        }
      }
      this.stream = null;
    }
    this.context = null;
    this.resampler = null;
    this.batcher = null;
    this.opts.onLevel?.(0);
  }

  // ---- Batch-VAD fallback path (`batch`) ------------------------------------

  private async startBatch(): Promise<void> {
    if (!this.opts.transcribeBatch) {
      this.failBeforeReady('Batch transcription handler is not configured.');
    }

    this.nextSeq = 0;
    this.nextCommitSeq = 0;
    this.completedBatch.clear();
    this.inFlightBatch = 0;
    this.pendingBatchPromises.clear();
    this.batchSpeaking = false;
    this.recentDictatedTail = '';

    this.setStatus('connecting');

    const vadOptions: VadOptions = {
      ...NOTE_DICTATION_VAD_OPTIONS,
      ...this.opts.vad,
    };

    const liveOpts: LiveListenOptions = {
      vad: vadOptions,
      ...(this.opts.deviceId !== undefined ? { deviceId: this.opts.deviceId } : {}),
      ...(this.opts.context !== undefined ? { context: this.opts.context } : {}),
      onSpeechStart: () => {
        if (this.ended || this.stopping) return;
        this.batchSpeaking = true;
        if (this.inFlightBatch === 0) {
          this.setStatus('buffering');
        }
      },
      onSpeechDiscarded: () => {
        if (this.ended || this.stopping) return;
        this.batchSpeaking = false;
        this.setStatus(this.inFlightBatch > 0 ? 'calling' : 'idle');
      },
      onUtterance: (utterance) => {
        this.batchSpeaking = false;
        this.enqueueBatchUtterance(utterance);
      },
      onLevel: (level) => {
        if (!this.ended) {
          this.opts.onLevel?.(level);
        }
      },
      onError: (message) => {
        if (this.ended || this.stopping) return;
        this.stopping = true;
        const ctrl = this.liveListen;
        this.liveListen = null;
        void ctrl?.stop();
        this.opts.onLevel?.(0);
        this.finishEnded('mic_disconnected', message);
      },
    };

    const controller = this.opts.createLiveListen
      ? this.opts.createLiveListen(liveOpts)
      : new LiveListenController(liveOpts);
    this.liveListen = controller;
    if (this.muted) {
      controller.setMuted?.(true);
    }

    try {
      await controller.start();
    } catch (err) {
      this.liveListen = null;
      const message =
        err instanceof Error ? err.message : 'Microphone access denied.';
      this.finishEnded('mic_error', message);
      throw err instanceof NoteDictationError ? err : new NoteDictationError(message);
    }

    if (this.ended || this.stopping) {
      await controller.stop();
      return;
    }

    this.setStatus('idle');
  }

  private enqueueBatchUtterance(utterance: RecordedUtterance): void {
    if (this.ended || !utterance.audioBase64 || !this.opts.transcribeBatch) return;

    const seq = this.nextSeq++;
    this.inFlightBatch++;
    if (!this.stopping) {
      this.setStatus('calling');
    }

    const contextTail = this.recentDictatedTail || this.opts.getContextTail?.() || '';
    const prompt = buildDictationPromptHint(this.opts.noteTitle, contextTail);

    const requestPromise = (async () => {
      try {
        const res = await this.opts.transcribeBatch!(
          {
            data: utterance.audioBase64,
            durationMs: utterance.durationMs,
          },
          {
            target: 'note',
            ...(this.opts.language !== undefined ? { language: this.opts.language } : {}),
            ...(prompt ? { prompt } : {}),
          },
        );
        const judgement = judgeDictationUtterance({
          text: res.text,
          ...(res.words ? { words: res.words } : {}),
          ...(res.durationSec !== undefined ? { durationSec: res.durationSec } : {}),
          durationMs: utterance.durationMs,
          ...(utterance.voicedMs !== undefined ? { voicedMs: utterance.voicedMs } : {}),
        });
        this.completedBatch.set(seq, {
          text: judgement.keep ? res.text.trim() : null,
        });
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : 'Could not transcribe dictated audio chunk.';
        this.completedBatch.set(seq, { text: null, warning: message });
      } finally {
        this.inFlightBatch = Math.max(0, this.inFlightBatch - 1);
        this.drainBatchCommitQueue();
        if (!this.ended && !this.stopping) {
          this.setStatus(
            this.inFlightBatch > 0 ? 'calling' : this.batchSpeaking ? 'buffering' : 'idle',
          );
        }
      }
    })();

    this.pendingBatchPromises.add(requestPromise);
    void requestPromise.finally(() => {
      this.pendingBatchPromises.delete(requestPromise);
    });
  }

  private drainBatchCommitQueue(): void {
    while (this.completedBatch.has(this.nextCommitSeq)) {
      const entry = this.completedBatch.get(this.nextCommitSeq)!;
      this.completedBatch.delete(this.nextCommitSeq);
      this.nextCommitSeq++;

      if (this.ended) continue;
      if (entry.warning) {
        this.opts.onWarning?.(entry.warning);
      }
      if (entry.text && entry.text.length > 0) {
        this.appendRecentTail(entry.text);
        this.opts.onCommit?.(entry.text);
      }
    }
  }

  private appendRecentTail(committed: string): void {
    const combined = this.recentDictatedTail
      ? `${this.recentDictatedTail} ${committed}`
      : committed;
    this.recentDictatedTail =
      combined.length > MAX_PROMPT_HINT_CHARS
        ? combined.slice(combined.length - MAX_PROMPT_HINT_CHARS)
        : combined;
  }

  private async stopBatch(): Promise<void> {
    const ctrl = this.liveListen;
    this.liveListen = null;
    if (ctrl) {
      // Flush any in-progress speech before stopping so trailing words are transcribed.
      ctrl.flush?.();
      await ctrl.stop();
    }
    this.opts.onLevel?.(0);

    if (this.pendingBatchPromises.size > 0) {
      const timeoutMs = this.opts.finalizeTimeoutMs ?? NOTE_DICTATION_FINALIZE_TIMEOUT_MS;
      const drainAll = Promise.allSettled([...this.pendingBatchPromises]).then(() => undefined);
      if (timeoutMs > 0) {
        await Promise.race([
          drainAll,
          new Promise<void>((resolve) => {
            setTimeout(resolve, timeoutMs);
          }),
        ]);
      } else {
        await drainAll;
      }
    }

    this.drainBatchCommitQueue();
    this.completedBatch.clear();
    this.finishEnded('stopped');
  }

  // ---- Shared lifecycle helpers ---------------------------------------------

  private failBeforeReady(message: string): never {
    this.finishEnded('unsupported', message);
    throw new NoteDictationError(message);
  }

  private setStatus(next: NoteDictationStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.opts.onStatus?.(next);
  }

  private finishEnded(reason: string, errorMessage?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.stopping = false;
    this.releaseNativeAudio?.();
    this.releaseNativeAudio = null;
    this.setStatus('stopped');
    if (errorMessage) {
      this.opts.onError?.(errorMessage);
    }
    this.opts.onEnded?.(reason);
  }
}
