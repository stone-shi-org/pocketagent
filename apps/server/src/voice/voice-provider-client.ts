import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  OPENAI_PROVIDER_DEFAULTS,
  effectiveSttStreamingMode,
  plannerModelHasCapability,
  resolveLiveSttGrpcTarget,
  type PlannerProviderKind,
  type SttStreamingMode,
} from '@pocketagent/protocol';
import type { Config } from '../config/index.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/index.js';
import {
  PLANNER_NOTE_DICTATION_STT_MODEL_ID_KEY,
  PLANNER_VOICE_STT_MODEL_ID_KEY,
  PLANNER_VOICE_TTS_MODEL_ID_KEY,
  decryptPlannerProviderSecret,
  insertPlannerModel,
  insertPlannerProvider,
  nextPlannerModelSortOrder,
  nextPlannerProviderSortOrder,
  readPlannerModelById,
  readPlannerModelByModelId,
  readPlannerNoteDictationLanguage,
  readPlannerProvider,
  writePlannerVoiceSttModelId,
  writePlannerVoiceTtsModelId,
  type PlannerModelRow,
  type PlannerProviderRow,
} from '../planner/store.js';
import {
  LiveSttError,
  createLiveSttClient,
  pcm16ToWav,
  type LiveSttModelEntry,
  type LiveSttTranscribeOptions,
  type LiveSttWord,
  type SynthesizedSpeech,
  type TranscriptionResult,
} from './live-stt-client.js';

/**
 * PA-306: Flag marking that legacy `live_stt_url` / `POCKETAGENT_LIVE_STT_URL`
 * settings have been migrated into a registered `"Live-STT"` provider + STT/TTS
 * model rows.
 */
export const PLANNER_VOICE_MIGRATED_KEY = 'planner_voice_migrated';

/**
 * Sentinel model IDs created by `migrateLegacyVoiceSettings` when the operator
 * configured `live_stt_url` without explicit `live_stt_model` /
 * `live_stt_tts_model` overrides. Omitted on the wire to `live-stt` so the
 * server uses its own configured default model.
 */
export const LIVE_STT_DEFAULT_STT_MODEL_ID = 'default-stt';
export const LIVE_STT_DEFAULT_TTS_MODEL_ID = 'default-tts';

const OPENAI_TTS_DEFAULT_VOICE = 'alloy';
const OPENAI_TTS_DEFAULT_SAMPLE_RATE_HZ = 24000;

export interface ResolvedVoiceTarget {
  /** `'catalog'` when resolved from `voiceSttModelId` / `voiceTtsModelId`, `'legacy'` for pre-migration fallback. */
  source: 'catalog' | 'legacy';
  providerId: string | null;
  providerKind: PlannerProviderKind;
  providerLabel: string | null;
  modelRowId: string | null;
  baseUrl: string;
  /** Upstream model ID to send on the wire, or `null` to let `live-stt` pick its default. */
  modelId: string | null;
  apiKey: string | null;
  keyError: string | null;
  sampleRateHz: number | null;
}

export interface VoiceSttClient {
  transcribe(
    pcm16: Buffer,
    modelOverride?: string | null,
    opts?: LiveSttTranscribeOptions,
  ): Promise<TranscriptionResult>;
}

export interface VoiceTtsClient {
  synthesize(text: string, modelOverride?: string | null): Promise<SynthesizedSpeech>;
}

export interface VoiceProviderClient extends VoiceSttClient, VoiceTtsClient {
  readonly providerKind: PlannerProviderKind;
  readonly baseUrl: string;
  readonly defaultModelId: string | null;
  readonly sampleRateHz: number | null;
  listModels(): Promise<LiveSttModelEntry[]>;
}

export type LegacyVoiceConfig = Partial<
  Pick<Config, 'liveSttUrl' | 'liveSttModel' | 'liveSttTtsModel'>
>;

function defaultBaseUrlForVoiceProvider(kind: PlannerProviderKind): string {
  if (kind === 'openai') return OPENAI_PROVIDER_DEFAULTS.baseUrl;
  return '';
}

function joinOpenAiAudioUrl(baseUrl: string, suffix: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) {
    return `${clean}${suffix}`;
  }
  return `${clean}/v1${suffix}`;
}

function normalizeLiveSttWireModel(model: string | null | undefined): string | undefined {
  const trimmed = model?.trim() ?? '';
  if (
    !trimmed ||
    trimmed === 'default' ||
    trimmed === LIVE_STT_DEFAULT_STT_MODEL_ID ||
    trimmed === LIVE_STT_DEFAULT_TTS_MODEL_ID
  ) {
    return undefined;
  }
  return trimmed;
}

function parseOpenAiAudioError(status: number, bodyText: string): LiveSttError {
  let message = `Voice service returned ${status}`;
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      message = parsed.error.trim();
    } else if (
      parsed?.error &&
      typeof parsed.error === 'object' &&
      typeof (parsed.error as { message?: unknown }).message === 'string' &&
      (parsed.error as { message: string }).message.trim()
    ) {
      message = (parsed.error as { message: string }).message.trim();
    } else if (bodyText.trim()) {
      message = `Voice service returned ${status}: ${bodyText.trim().slice(0, 300)}`;
    }
  } catch {
    if (bodyText.trim()) {
      message = `Voice service returned ${status}: ${bodyText.trim().slice(0, 300)}`;
    }
  }
  return new LiveSttError(message, status === 503 || status === 429);
}

/**
 * PA-306: Resolves the active Speech-to-Text (STT) provider and model from
 * `voiceSttModelId` (`planner_models` row with `stt` capability), falling back
 * to legacy `liveSttUrl` / `live_stt_url` settings when unassigned.
 */
export function resolveVoiceSttTarget(
  db: Db,
  settingsEncKey: Buffer | undefined,
  legacyConfig?: LegacyVoiceConfig,
): ResolvedVoiceTarget | null {
  const rowId = readSetting(db, PLANNER_VOICE_STT_MODEL_ID_KEY)?.trim() || null;
  if (rowId) {
    const model = readPlannerModelById(db, rowId);
    if (model && plannerModelHasCapability(model, 'stt')) {
      const provider = readPlannerProvider(db, model.providerId);
      if (provider) {
        const baseUrl = provider.baseUrl.trim() || defaultBaseUrlForVoiceProvider(provider.kind);
        if (baseUrl.length > 0) {
          const { apiKey, error } = decryptPlannerProviderSecret(provider, settingsEncKey);
          return {
            source: 'catalog',
            providerId: provider.id,
            providerKind: provider.kind,
            providerLabel: provider.label,
            modelRowId: model.id,
            baseUrl,
            modelId: model.modelId,
            apiKey,
            keyError: error,
            sampleRateHz: model.sampleRateHz,
          };
        }
      }
    }
  }

  const legacyUrl =
    legacyConfig?.liveSttUrl?.trim() ||
    (legacyConfig?.liveSttUrl === undefined ? (readSetting(db, 'live_stt_url')?.trim() ?? '') : '');
  if (legacyUrl) {
    const legacyModel =
      legacyConfig?.liveSttModel?.trim() ||
      (legacyConfig?.liveSttModel === undefined
        ? (readSetting(db, 'live_stt_model')?.trim() ?? '')
        : '') ||
      null;
    return {
      source: 'legacy',
      providerId: null,
      providerKind: 'live-stt',
      providerLabel: null,
      modelRowId: null,
      baseUrl: legacyUrl,
      modelId: legacyModel,
      apiKey: null,
      keyError: null,
      sampleRateHz: null,
    };
  }

  return null;
}

export interface ResolvedNoteDictationSttCapabilities {
  hasEou: boolean | null;
  hasPunctuation: boolean | null;
  multilingual: boolean | null;
}

export interface ResolvedNoteDictationSttTarget extends ResolvedVoiceTarget {
  /** Whether the model came from `noteDictationSttModelId`, inherited `voiceSttModelId`, or legacy `liveSttUrl`. */
  selectionSource: 'note_dictation' | 'voice_stt' | 'legacy';
  /** Full catalog model row when resolved from `planner_models`, else `null`. */
  model: PlannerModelRow | null;
  /** Full catalog provider row when resolved from `planner_providers`, else `null`. */
  provider: PlannerProviderRow | null;
  /** Effective STT transport mode (`'batch'` when unset). */
  sttStreamingMode: SttStreamingMode;
  /** Known STT capability hints (`null` when unknown). */
  capabilities: ResolvedNoteDictationSttCapabilities;
  /** Explicit provider gRPC override (`provider.grpcUrl`), if set. */
  grpcUrl: string | null;
  /**
   * Effective `host:port` gRPC target (`provider.grpcUrl` -> discovered `grpc_port` -> `<baseUrl hostname>:50051`)
   * for `live-stt` providers / `live_stt_grpc` models, or `null` otherwise (scheme stripped).
   */
  grpcTarget: string | null;
  /**
   * PA-317: Whether to dial `grpcTarget` over TLS (`grpc.credentials.createSsl()`):
   * true when `grpcUrl` uses `grpcs://`/`https://`, or when `grpcUrl` is unset and `baseUrl` uses `https://`.
   */
  grpcUseTls: boolean;
  /** Configured default dictation language (ISO-639-1 / BCP-47 tag, or `''` for auto-detect). */
  language: string;
}

export interface ResolveNoteDictationSttOptions {
  legacyConfig?: LegacyVoiceConfig;
  /** Optional `grpc_port` discovered from `live-stt` `GET /api/config`. */
  discoveredGrpcPort?: number | null;
}

/**
 * PA-316: Best-effort in-memory cache of `grpc_port` values discovered from
 * `live-stt` `GET /api/config`, keyed by `planner_providers.id`. Invalidated
 * whenever a provider's URL/gRPC settings change or the provider is deleted.
 */
const discoveredLiveSttGrpcPorts = new Map<string, number>();

export function recordDiscoveredLiveSttGrpcPort(providerId: string, grpcPort: number): void {
  if (Number.isInteger(grpcPort) && grpcPort >= 1 && grpcPort <= 65535) {
    discoveredLiveSttGrpcPorts.set(providerId, grpcPort);
  }
}

export function getDiscoveredLiveSttGrpcPort(providerId: string): number | null {
  return discoveredLiveSttGrpcPorts.get(providerId) ?? null;
}

export function clearDiscoveredLiveSttGrpcPort(providerId?: string): void {
  if (providerId === undefined) {
    discoveredLiveSttGrpcPorts.clear();
  } else {
    discoveredLiveSttGrpcPorts.delete(providerId);
  }
}

function buildCatalogNoteDictationTarget(
  db: Db,
  settingsEncKey: Buffer | undefined,
  model: PlannerModelRow,
  selectionSource: 'note_dictation' | 'voice_stt',
  language: string,
  discoveredGrpcPort?: number | null,
): ResolvedNoteDictationSttTarget | null {
  if (!plannerModelHasCapability(model, 'stt')) return null;
  const provider = readPlannerProvider(db, model.providerId);
  if (!provider) return null;
  const baseUrl = provider.baseUrl.trim() || defaultBaseUrlForVoiceProvider(provider.kind);
  if (baseUrl.length === 0) return null;

  const { apiKey, error } = decryptPlannerProviderSecret(provider, settingsEncKey);
  const sttStreamingMode = effectiveSttStreamingMode(model.sttStreamingMode);
  const resolvedDiscoveredPort =
    discoveredGrpcPort !== undefined
      ? discoveredGrpcPort
      : getDiscoveredLiveSttGrpcPort(provider.id);
  const resolvedGrpc =
    provider.kind === 'live-stt' || sttStreamingMode === 'live_stt_grpc'
      ? resolveLiveSttGrpcTarget(baseUrl, provider.grpcUrl, resolvedDiscoveredPort)
      : null;

  return {
    source: 'catalog',
    selectionSource,
    providerId: provider.id,
    providerKind: provider.kind,
    providerLabel: provider.label,
    modelRowId: model.id,
    baseUrl,
    modelId: model.modelId,
    apiKey,
    keyError: error,
    sampleRateHz: model.sampleRateHz,
    model,
    provider,
    sttStreamingMode,
    capabilities: {
      hasEou: model.sttHasEou,
      hasPunctuation: model.sttHasPunctuation,
      multilingual: model.sttMultilingual,
    },
    grpcUrl: provider.grpcUrl,
    grpcTarget: resolvedGrpc?.address ?? null,
    grpcUseTls: resolvedGrpc?.useTls ?? false,
    language,
  };
}

function buildLegacyStreamingSttTarget(
  db: Db,
  language: string,
  opts?: ResolveNoteDictationSttOptions,
): ResolvedNoteDictationSttTarget | null {
  const legacyConfig = opts?.legacyConfig;
  const legacyUrl =
    legacyConfig?.liveSttUrl?.trim() ||
    (legacyConfig?.liveSttUrl === undefined ? (readSetting(db, 'live_stt_url')?.trim() ?? '') : '');
  if (!legacyUrl) return null;

  const legacyModel =
    legacyConfig?.liveSttModel?.trim() ||
    (legacyConfig?.liveSttModel === undefined
      ? (readSetting(db, 'live_stt_model')?.trim() ?? '')
      : '') ||
    null;
  const resolvedGrpc = resolveLiveSttGrpcTarget(
    legacyUrl,
    null,
    opts?.discoveredGrpcPort ?? null,
  );
  return {
    source: 'legacy',
    selectionSource: 'legacy',
    providerId: null,
    providerKind: 'live-stt',
    providerLabel: null,
    modelRowId: null,
    baseUrl: legacyUrl,
    modelId: legacyModel,
    apiKey: null,
    keyError: null,
    sampleRateHz: null,
    model: null,
    provider: null,
    sttStreamingMode: 'batch',
    capabilities: {
      hasEou: null,
      hasPunctuation: null,
      multilingual: null,
    },
    grpcUrl: null,
    grpcTarget: resolvedGrpc?.address ?? null,
    grpcUseTls: resolvedGrpc?.useTls ?? false,
    language,
  };
}

/**
 * PA-316: Resolves the active Speech-to-Text target for Notes voice dictation:
 * 1. Explicit `noteDictationSttModelId` (must reference a catalogued `stt` model).
 * 2. Falls back to `voiceSttModelId` when `noteDictationSttModelId` is unset.
 * 3. Falls back to legacy `liveSttUrl` / `live_stt_url` when neither catalog pointer is set.
 *
 * Returns the resolved model, provider, effective `sttStreamingMode`, capability
 * hints (`hasEou`, `hasPunctuation`, `multilingual`), effective gRPC target
 * (`provider.grpcUrl` -> discovered `grpc_port` -> `<baseUrl hostname>:50051`),
 * and configured dictation `language`.
 */
export function resolveNoteDictationSttTarget(
  db: Db,
  settingsEncKey: Buffer | undefined,
  opts?: ResolveNoteDictationSttOptions,
): ResolvedNoteDictationSttTarget | null {
  const language = readPlannerNoteDictationLanguage(db);

  const tryCatalogRow = (
    rowId: string | null,
    selectionSource: 'note_dictation' | 'voice_stt',
  ): ResolvedNoteDictationSttTarget | null => {
    if (!rowId) return null;
    const model = readPlannerModelById(db, rowId);
    if (!model) return null;
    return buildCatalogNoteDictationTarget(
      db,
      settingsEncKey,
      model,
      selectionSource,
      language,
      opts?.discoveredGrpcPort,
    );
  };

  const noteDictationRowId =
    readSetting(db, PLANNER_NOTE_DICTATION_STT_MODEL_ID_KEY)?.trim() || null;
  const fromNoteDictation = tryCatalogRow(noteDictationRowId, 'note_dictation');
  if (fromNoteDictation) return fromNoteDictation;

  const voiceSttRowId = readSetting(db, PLANNER_VOICE_STT_MODEL_ID_KEY)?.trim() || null;
  const fromVoiceStt = tryCatalogRow(voiceSttRowId, 'voice_stt');
  if (fromVoiceStt) return fromVoiceStt;

  return buildLegacyStreamingSttTarget(db, language, opts);
}

export interface ResolveStreamingSttTargetOptions extends ResolveNoteDictationSttOptions {
  target: 'note' | 'voice';
  /** Optional catalog model row ID or upstream model ID override. */
  modelIdOverride?: string | null;
  /**
   * Optional explicit language override:
   * - `undefined`: inherit Settings default (`noteDictationLanguage` for `note`, `''` for `voice`).
   * - `''`: explicit auto-detect overriding any non-empty Settings default.
   * - non-empty BCP-47 / ISO-639-1 tag: use verbatim.
   */
  languageOverride?: string;
}

export type ResolveStreamingSttTargetResult =
  | { ok: true; target: ResolvedNoteDictationSttTarget }
  | { ok: false; code: 'not_configured' | 'invalid_model'; message: string };

/**
 * PA-317: Resolves the streaming STT target for `GET /api/voice/stream`.
 * - `target === 'note'` uses `resolveNoteDictationSttTarget`.
 * - `target === 'voice'` uses `voiceSttModelId` (falling back to legacy `liveSttUrl`),
 *   without consulting `noteDictationSttModelId` or `noteDictationLanguage`.
 * - `modelIdOverride` accepts either a catalog row ID or an upstream `modelId`.
 * - `languageOverride` overrides the Settings default even when explicitly `''`.
 */
export function resolveStreamingSttTarget(
  db: Db,
  settingsEncKey: Buffer | undefined,
  opts: ResolveStreamingSttTargetOptions,
): ResolveStreamingSttTargetResult {
  const baseTarget: ResolvedNoteDictationSttTarget | null =
    opts.target === 'note'
      ? resolveNoteDictationSttTarget(db, settingsEncKey, opts)
      : (() => {
          const voiceRowId = readSetting(db, PLANNER_VOICE_STT_MODEL_ID_KEY)?.trim() || null;
          if (voiceRowId) {
            const model = readPlannerModelById(db, voiceRowId);
            if (model) {
              const resolved = buildCatalogNoteDictationTarget(
                db,
                settingsEncKey,
                model,
                'voice_stt',
                '',
                opts.discoveredGrpcPort,
              );
              if (resolved) return resolved;
            }
          }
          return buildLegacyStreamingSttTarget(db, '', opts);
        })();

  const defaultLanguage =
    opts.target === 'note'
      ? (baseTarget?.language ?? readPlannerNoteDictationLanguage(db))
      : '';
  const effectiveLanguage =
    opts.languageOverride !== undefined ? opts.languageOverride : defaultLanguage;

  const rawOverride = opts.modelIdOverride?.trim() ?? '';
  if (rawOverride.length > 0) {
    const selectionSource = opts.target === 'note' ? 'note_dictation' : 'voice_stt';
    const byRowId = readPlannerModelById(db, rawOverride);
    if (byRowId) {
      if (!plannerModelHasCapability(byRowId, 'stt')) {
        return {
          ok: false,
          code: 'invalid_model',
          message: 'The requested model does not support speech-to-text (stt).',
        };
      }
      const resolved = buildCatalogNoteDictationTarget(
        db,
        settingsEncKey,
        byRowId,
        selectionSource,
        effectiveLanguage,
        opts.discoveredGrpcPort,
      );
      if (!resolved) {
        return {
          ok: false,
          code: 'not_configured',
          message: 'The requested STT model provider is not configured.',
        };
      }
      return { ok: true, target: resolved };
    }

    const byModelId =
      (baseTarget?.providerId
        ? readPlannerModelByModelId(db, rawOverride, baseTarget.providerId)
        : null) ?? readPlannerModelByModelId(db, rawOverride);
    if (byModelId) {
      if (!plannerModelHasCapability(byModelId, 'stt')) {
        return {
          ok: false,
          code: 'invalid_model',
          message: 'The requested model does not support speech-to-text (stt).',
        };
      }
      const resolved = buildCatalogNoteDictationTarget(
        db,
        settingsEncKey,
        byModelId,
        selectionSource,
        effectiveLanguage,
        opts.discoveredGrpcPort,
      );
      if (!resolved) {
        return {
          ok: false,
          code: 'not_configured',
          message: 'The requested STT model provider is not configured.',
        };
      }
      return { ok: true, target: resolved };
    }

    if (!baseTarget) {
      return {
        ok: false,
        code: 'not_configured',
        message: 'No STT model is configured on this server.',
      };
    }
    return {
      ok: true,
      target: {
        ...baseTarget,
        modelId: rawOverride,
        language: effectiveLanguage,
      },
    };
  }

  if (!baseTarget) {
    return {
      ok: false,
      code: 'not_configured',
      message: 'No STT model is configured on this server.',
    };
  }

  return {
    ok: true,
    target: {
      ...baseTarget,
      language: effectiveLanguage,
    },
  };
}

/**
 * PA-306: Resolves the active Text-to-Speech (TTS) provider and model from
 * `voiceTtsModelId` (`planner_models` row with `tts` capability), falling back
 * to legacy `liveSttUrl` / `live_stt_url` settings when unassigned.
 */
export function resolveVoiceTtsTarget(
  db: Db,
  settingsEncKey: Buffer | undefined,
  legacyConfig?: LegacyVoiceConfig,
): ResolvedVoiceTarget | null {
  const rowId = readSetting(db, PLANNER_VOICE_TTS_MODEL_ID_KEY)?.trim() || null;
  if (rowId) {
    const model = readPlannerModelById(db, rowId);
    if (model && plannerModelHasCapability(model, 'tts')) {
      const provider = readPlannerProvider(db, model.providerId);
      if (provider) {
        const baseUrl = provider.baseUrl.trim() || defaultBaseUrlForVoiceProvider(provider.kind);
        if (baseUrl.length > 0) {
          const { apiKey, error } = decryptPlannerProviderSecret(provider, settingsEncKey);
          return {
            source: 'catalog',
            providerId: provider.id,
            providerKind: provider.kind,
            providerLabel: provider.label,
            modelRowId: model.id,
            baseUrl,
            modelId: model.modelId,
            apiKey,
            keyError: error,
            sampleRateHz: model.sampleRateHz,
          };
        }
      }
    }
  }

  const legacyUrl =
    legacyConfig?.liveSttUrl?.trim() ||
    (legacyConfig?.liveSttUrl === undefined ? (readSetting(db, 'live_stt_url')?.trim() ?? '') : '');
  if (legacyUrl) {
    const legacyModel =
      legacyConfig?.liveSttTtsModel?.trim() ||
      (legacyConfig?.liveSttTtsModel === undefined
        ? (readSetting(db, 'live_stt_tts_model')?.trim() ?? '')
        : '') ||
      null;
    return {
      source: 'legacy',
      providerId: null,
      providerKind: 'live-stt',
      providerLabel: null,
      modelRowId: null,
      baseUrl: legacyUrl,
      modelId: legacyModel,
      apiKey: null,
      keyError: null,
      sampleRateHz: null,
    };
  }

  return null;
}

/**
 * PA-306: Unified VoiceProviderClient bridging both:
 * - `live-stt` providers via `createLiveSttClient` (preserving `verbose_json`
 *   word confidences for PA-85, model-specific PCM sample rates, and retryable
 *   503 mapping).
 * - OpenAI / `audio-openai` / `openai-compatible` providers via
 *   `/v1/audio/transcriptions` and `/v1/audio/speech` with optional
 *   `Authorization: Bearer` header.
 */
export function createVoiceProviderClient(
  target: ResolvedVoiceTarget,
  fetchImpl: typeof fetch = fetch,
): VoiceProviderClient {
  if (target.keyError) {
    const errMsg = target.keyError;
    return {
      providerKind: target.providerKind,
      baseUrl: target.baseUrl,
      defaultModelId: target.modelId,
      sampleRateHz: target.sampleRateHz,
      async transcribe(): Promise<TranscriptionResult> {
        throw new LiveSttError(errMsg, false);
      },
      async synthesize(): Promise<SynthesizedSpeech> {
        throw new LiveSttError(errMsg, false);
      },
      async listModels(): Promise<LiveSttModelEntry[]> {
        return [];
      },
    };
  }

  if (target.providerKind === 'live-stt') {
    const defaultClient = createLiveSttClient(target.baseUrl, fetchImpl, {
      apiKey: target.apiKey,
      sampleRateHz: target.sampleRateHz,
    });
    const overrideClient = createLiveSttClient(target.baseUrl, fetchImpl, {
      apiKey: target.apiKey,
    });

    return {
      providerKind: target.providerKind,
      baseUrl: target.baseUrl,
      defaultModelId: target.modelId,
      sampleRateHz: target.sampleRateHz,
      async transcribe(
        pcm16: Buffer,
        modelOverride?: string | null,
        transcribeOpts?: LiveSttTranscribeOptions,
      ): Promise<TranscriptionResult> {
        const effectiveRaw = modelOverride !== undefined ? modelOverride : target.modelId;
        const wireModel = normalizeLiveSttWireModel(effectiveRaw);
        return defaultClient.transcribe(pcm16, wireModel, transcribeOpts);
      },
      async synthesize(text: string, modelOverride?: string | null): Promise<SynthesizedSpeech> {
        const isExplicitOverride =
          modelOverride !== undefined &&
          modelOverride !== null &&
          modelOverride.trim().length > 0 &&
          modelOverride.trim() !== (target.modelId ?? '');
        const effectiveRaw = modelOverride !== undefined ? modelOverride : target.modelId;
        const wireModel = normalizeLiveSttWireModel(effectiveRaw);
        const client = isExplicitOverride ? overrideClient : defaultClient;
        return client.synthesize(text, wireModel);
      },
      listModels: () => defaultClient.listModels(),
    };
  }

  // OpenAI / audio-openai / openai-compatible audio endpoints
  const apiKey = target.apiKey?.trim() || null;
  const authHeaders = (extra?: Record<string, string>): Record<string, string> => ({
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    ...extra,
  });

  return {
    providerKind: target.providerKind,
    baseUrl: target.baseUrl,
    defaultModelId: target.modelId,
    sampleRateHz: target.sampleRateHz,

    async transcribe(
      pcm16: Buffer,
      modelOverride?: string | null,
      transcribeOpts?: LiveSttTranscribeOptions,
    ): Promise<TranscriptionResult> {
      const wav = pcm16ToWav(pcm16);
      const effectiveModel = (modelOverride !== undefined ? modelOverride : target.modelId)?.trim() || '';
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
      if (effectiveModel) {
        form.append('model', effectiveModel);
      }
      if (transcribeOpts?.language?.trim()) {
        form.append('language', transcribeOpts.language.trim());
      }
      if (transcribeOpts?.prompt?.trim()) {
        form.append('prompt', transcribeOpts.prompt.trim());
      }
      form.append('response_format', 'json');

      const url = joinOpenAiAudioUrl(target.baseUrl, '/audio/transcriptions');
      let response: Response;
      try {
        const headers = authHeaders();
        response = await fetchImpl(url, {
          method: 'POST',
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          body: form,
        });
      } catch (err) {
        throw new LiveSttError(
          `Could not reach the voice service: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }

      const rawText = await response.text();
      if (!response.ok) {
        throw parseOpenAiAudioError(response.status, rawText);
      }

      let body: unknown;
      try {
        body = rawText ? JSON.parse(rawText) : {};
      } catch {
        const trimmed = rawText.trim();
        if (trimmed.length > 0) {
          return { text: trimmed };
        }
        throw new LiveSttError('The voice service returned an unreadable response.', false);
      }

      const transcript = (body as { text?: unknown }).text;
      if (typeof transcript !== 'string') {
        throw new LiveSttError('The voice service response was missing a transcript.', false);
      }

      const rawWords = (body as { words?: unknown }).words;
      const words = Array.isArray(rawWords)
        ? rawWords.flatMap((entry): LiveSttWord[] => {
            if (!entry || typeof entry !== 'object') return [];
            const w = entry as { word?: unknown; start?: unknown; end?: unknown; confidence?: unknown };
            if (typeof w.word !== 'string') return [];
            return [
              {
                word: w.word,
                ...(typeof w.start === 'number' ? { start: w.start } : {}),
                ...(typeof w.end === 'number' ? { end: w.end } : {}),
                ...(typeof w.confidence === 'number' ? { confidence: w.confidence } : {}),
              },
            ];
          })
        : undefined;
      const rawDuration = (body as { duration?: unknown }).duration;
      const durationSec = typeof rawDuration === 'number' ? rawDuration : undefined;

      return {
        text: transcript,
        ...(words ? { words } : {}),
        ...(durationSec !== undefined ? { durationSec } : {}),
      };
    },

    async synthesize(text: string, modelOverride?: string | null): Promise<SynthesizedSpeech> {
      const effectiveModel = (modelOverride !== undefined ? modelOverride : target.modelId)?.trim() || '';
      const payload: Record<string, unknown> = {
        input: text,
        voice: OPENAI_TTS_DEFAULT_VOICE,
        response_format: 'pcm',
      };
      if (effectiveModel) {
        payload.model = effectiveModel;
      }

      const url = joinOpenAiAudioUrl(target.baseUrl, '/audio/speech');
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify(payload),
        });
      } catch (err) {
        throw new LiveSttError(
          `Could not reach the voice service: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw parseOpenAiAudioError(response.status, bodyText);
      }

      const pcm = Buffer.from(await response.arrayBuffer());
      const isExplicitOverride =
        modelOverride !== undefined &&
        modelOverride !== null &&
        modelOverride.trim().length > 0 &&
        modelOverride.trim() !== (target.modelId ?? '');
      const headerRateRaw =
        response.headers.get('x-sample-rate') ?? response.headers.get('x-audio-sample-rate');
      const headerRate = headerRateRaw ? Number(headerRateRaw) : NaN;
      const sampleRateHz =
        !isExplicitOverride &&
        typeof target.sampleRateHz === 'number' &&
        Number.isInteger(target.sampleRateHz) &&
        target.sampleRateHz > 0
          ? target.sampleRateHz
          : Number.isInteger(headerRate) && headerRate > 0
            ? headerRate
            : effectiveModel.toLowerCase().includes('piper')
              ? 22050
              : OPENAI_TTS_DEFAULT_SAMPLE_RATE_HZ;
      return { pcm, sampleRateHz };
    },

    async listModels(): Promise<LiveSttModelEntry[]> {
      return [];
    },
  };
}

/**
 * PA-306: One-time boot migration of legacy `live_stt_url` / `POCKETAGENT_LIVE_STT_URL`
 * into a registered `"Live-STT"` (`kind: 'live-stt'`) provider + STT and TTS
 * `planner_models` rows linked via `voiceSttModelId` and `voiceTtsModelId`.
 */
export function migrateLegacyVoiceSettings(
  db: Db,
  config: Pick<Config, 'liveSttUrl' | 'liveSttModel' | 'liveSttTtsModel'>,
  logger?: Pick<FastifyBaseLogger, 'info' | 'warn'>,
): boolean {
  if (readSetting(db, PLANNER_VOICE_MIGRATED_KEY) !== null) return false;
  if (
    readSetting(db, PLANNER_VOICE_STT_MODEL_ID_KEY)?.trim() ||
    readSetting(db, PLANNER_VOICE_TTS_MODEL_ID_KEY)?.trim()
  ) {
    return false;
  }

  const legacyUrl = (config.liveSttUrl ?? readSetting(db, 'live_stt_url') ?? '').trim().replace(/\/+$/, '');
  if (!legacyUrl) return false;

  const legacySttModel = (config.liveSttModel ?? readSetting(db, 'live_stt_model') ?? '').trim();
  const legacyTtsModel = (config.liveSttTtsModel ?? readSetting(db, 'live_stt_tts_model') ?? '').trim();
  const now = Date.now();

  const provider = insertPlannerProvider(db, {
    id: crypto.randomUUID(),
    label: 'Live-STT',
    kind: 'live-stt',
    baseUrl: legacyUrl,
    endpoints: ['openai'],
    secretCiphertext: null,
    allowUnattended: false,
    sortOrder: nextPlannerProviderSortOrder(db),
    createdAt: now,
  });

  const sttModel = insertPlannerModel(db, {
    id: crypto.randomUUID(),
    providerId: provider.id,
    modelId: legacySttModel || LIVE_STT_DEFAULT_STT_MODEL_ID,
    label: legacySttModel || 'Live-STT Default (STT)',
    supportsEffort: false,
    defaultEffort: null,
    capabilities: ['stt'],
    sortOrder: nextPlannerModelSortOrder(db),
    createdAt: now,
  });

  const ttsSampleRateHz = legacyTtsModel.toLowerCase().includes('piper') ? 22050 : 24000;
  const ttsModel = insertPlannerModel(db, {
    id: crypto.randomUUID(),
    providerId: provider.id,
    modelId: legacyTtsModel || LIVE_STT_DEFAULT_TTS_MODEL_ID,
    label: legacyTtsModel || 'Live-STT Default (TTS)',
    supportsEffort: false,
    defaultEffort: null,
    capabilities: ['tts'],
    sampleRateHz: ttsSampleRateHz,
    sortOrder: nextPlannerModelSortOrder(db),
    createdAt: now,
  });

  writePlannerVoiceSttModelId(db, sttModel.id);
  writePlannerVoiceTtsModelId(db, ttsModel.id);

  // Clear legacy settings keys (as empty strings so `seedSettingsFromEnvIfNeeded`
  // will never re-seed from `.env` on subsequent boots) and sync live `config`.
  writeSetting(db, 'live_stt_url', '');
  writeSetting(db, 'live_stt_model', '');
  writeSetting(db, 'live_stt_tts_model', '');
  config.liveSttUrl = null;
  config.liveSttModel = null;
  config.liveSttTtsModel = null;
  writeSetting(db, PLANNER_VOICE_MIGRATED_KEY, String(now));

  logger?.info(
    {
      providerId: provider.id,
      sttModelRowId: sttModel.id,
      ttsModelRowId: ttsModel.id,
    },
    'migrated legacy live-stt settings into provider catalog',
  );
  return true;
}
