import { useEffect, useState } from 'react';
import {
  DEFAULT_GEMINI_LIVE_IDLE_MINUTES,
  GEMINI_PROVIDER_DEFAULTS,
  IDEOGRAM_PROVIDER_DEFAULTS,
  OPENAI_PROVIDER_DEFAULTS,
  deriveLiveSttGrpcAddress,
  effectiveSttStreamingMode,
  plannerModelHasCapability,
  plannerModelSupportsImages,
  type GeminiLiveSettingsDto,
  type NoteDictationCleanupMode,
  type PlannerModel,
  type PlannerProvider,
  type SettingsResponse,
  type SttStreamingMode,
  type TestPlannerEmbeddingResponse,
  type UpdateGeminiLiveSettingsRequest,
  type UpdateSettingsRequest,
} from '@pocketagent/protocol';
import { GEMINI_LIVE_PREBUILT_VOICES } from './ProviderCatalogHelpers.js';
import { Icon } from './Icon.js';

/** PA-316: Human-readable transport labels for catalogued STT models. */
export const STT_STREAMING_MODE_LABELS: Readonly<Record<SttStreamingMode, string>> = {
  live_stt_grpc: 'Streaming (gRPC)',
  openai_realtime: 'Realtime (WS)',
  batch: 'Batch',
};

const NOTE_DICTATION_LANGUAGE_SUGGESTIONS: readonly string[] = [
  'en',
  'en-US',
  'zh',
  'zh-CN',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
];

type RuntimeSettings = SettingsResponse['settings'];

function providerBaseUrlHint(provider: PlannerProvider | undefined): string {
  if (!provider) return '';
  if (provider.baseUrl) return provider.baseUrl;
  if (provider.kind === 'openai') return OPENAI_PROVIDER_DEFAULTS.baseUrl;
  if (provider.kind === 'ideogram') return IDEOGRAM_PROVIDER_DEFAULTS.baseUrl;
  if (provider.kind === 'anthropic' || provider.kind === 'claude-oauth') {
    return 'https://api.anthropic.com';
  }
  if (provider.kind === 'codex-oauth') return 'https://chatgpt.com/backend-api/codex';
  if (provider.kind === 'gemini') return GEMINI_PROVIDER_DEFAULTS.baseUrl;
  return '';
}

function providerTargetLabel(provider: PlannerProvider | undefined): string {
  if (!provider) return 'this provider';
  const hint = providerBaseUrlHint(provider);
  return hint ? `${provider.label} (${hint})` : provider.label;
}

/**
 * PA-165: the one thing a title model changes about where data goes — a chat
 * whose own model is on another provider still sends its first message here.
 */
export function titleModelDisclosure(
  titleModelId: string | null,
  models: PlannerModel[] | null,
  providers: PlannerProvider[] | null,
): string | null {
  if (!titleModelId) return null;
  const model = models?.find((m) => m.id === titleModelId);
  if (!model) {
    return 'This model is no longer in the catalog, so each chat titles itself with its own model.';
  }
  const provider = providers?.find((p) => p.id === model.providerId);
  return `Each new chat's first message is sent to ${provider?.label ?? 'this provider'} to be titled, whichever provider the chat itself uses.`;
}

/**
 * PA-298: privacy disclosure for the configured handwriting recognition model —
 * names the provider and its base URL.
 */
export function handwritingModelDisclosure(
  handwritingModelId: string | null,
  models: PlannerModel[] | null,
  providers: PlannerProvider[] | null,
): string | null {
  if (!handwritingModelId) {
    return 'No handwriting model selected. Pick an image-capable chat model here before turning recognition on in a vault.';
  }
  const model = models?.find((m) => m.id === handwritingModelId);
  if (!model) {
    return 'This model is no longer in the catalog; handwriting recognition will not run until a new image-capable model is selected.';
  }
  const provider = providers?.find((p) => p.id === model.providerId);
  const target = providerTargetLabel(provider);
  return `When handwriting recognition is enabled on a vault, cropped handwritten ink groups and page layout context (dates, time slots, sections) are sent to ${target}. Page images and recognized text are never logged.`;
}

/**
 * PA-299: provider & cost disclosure for the configured Image generation model.
 */
export function stickerImageModelDisclosure(
  stickerImageModelId: string | null,
  models: PlannerModel[] | null,
  providers: PlannerProvider[] | null,
): string | null {
  if (!stickerImageModelId) {
    return 'No image generation model selected. Pick a model tagged with the `image` capability (such as Ideogram, Gemini Nano Banana / Image, Imagen, or GPT-Image) to enable AI stickers, `generate_image`, and `edit_image`.';
  }
  const model = models?.find((m) => m.id === stickerImageModelId);
  if (!model) {
    return 'This model is no longer in the catalog; AI image generation will not run until a new `image`-capable model is selected.';
  }
  const provider = providers?.find((p) => p.id === model.providerId);
  const target = providerTargetLabel(provider);
  return `Prompts are sent to ${target} using ${model.label}. Each generated image incurs per-image API costs billed by ${provider?.label ?? 'your provider'}.`;
}

/**
 * PA-307: status & disclosure for the unified Embeddings model assignment
 * (shared across Pocket Agent Memory and Notes / Document workspaces).
 */
export function embeddingModelDisclosure(
  embeddingModelRowId: string | null,
  models: PlannerModel[] | null,
  providers: PlannerProvider[] | null,
  legacy?: { baseUrl: string | null; modelId: string | null },
): { text: string; tone: 'neutral' | 'ok' | 'warn' } {
  if (!embeddingModelRowId) {
    if (legacy?.baseUrl && legacy?.modelId) {
      return {
        text: `Using legacy embedding endpoint (${legacy.modelId} at ${legacy.baseUrl}). Pick an embedding model above to manage it through the provider catalog.`,
        tone: 'warn',
      };
    }
    return {
      text: 'Not configured — Memory and Notes / Document search use lexical keyword ranking only.',
      tone: 'neutral',
    };
  }
  const model = models?.find((m) => m.id === embeddingModelRowId);
  if (!model) {
    return {
      text: 'This embedding model is no longer in the catalog; semantic search falls back to lexical ranking until another `embedding` model is selected.',
      tone: 'warn',
    };
  }
  const provider = providers?.find((p) => p.id === model.providerId);
  if (provider?.keyUnreadable) {
    return {
      text: `Provider "${provider.label}" has an unreadable credential — re-enter its API key on the left to use embeddings.`,
      tone: 'warn',
    };
  }
  const target = providerTargetLabel(provider);
  return {
    text: `Shared across Pocket Agent Memory and Notes / Document workspaces, plus opt-in Chat Transcript Search. Text chunks are sent to ${target} using ${model.label}.`,
    tone: 'ok',
  };
}

/**
 * PA-307: status & disclosure for the Gemini Live model assignment.
 */
export function geminiLiveModelDisclosure(
  geminiLiveModelId: string | null,
  models: PlannerModel[] | null,
  providers: PlannerProvider[] | null,
  geminiLiveSettings?: GeminiLiveSettingsDto | null,
): { text: string; tone: 'neutral' | 'ok' | 'warn' } {
  if (!geminiLiveModelId) {
    if (geminiLiveSettings?.available) {
      return {
        text: `Using legacy Gemini Live configuration (${geminiLiveSettings.model}). Pick a Gemini Live model above to manage it through your Gemini provider.`,
        tone: 'warn',
      };
    }
    return {
      text: 'Not configured — assign a `live` model on a Gemini (Google AI Studio) provider to enable Gemini Live for Pocket Agents.',
      tone: 'neutral',
    };
  }
  const model = models?.find((m) => m.id === geminiLiveModelId);
  if (!model) {
    return {
      text: 'This model is no longer in the catalog — pick another `live` model on a Gemini provider.',
      tone: 'warn',
    };
  }
  const provider = providers?.find((p) => p.id === model.providerId);
  if (!provider || provider.kind !== 'gemini') {
    return {
      text: 'Gemini Live requires a model on a Gemini (Google AI Studio) provider.',
      tone: 'warn',
    };
  }
  if (provider.keyUnreadable) {
    return {
      text: `The API key on "${provider.label}" cannot be decrypted with this server's encryption key — re-enter it on the left.`,
      tone: 'warn',
    };
  }
  if (!provider.hasApiKey) {
    return {
      text: `Provider "${provider.label}" has no API key yet — add your Google AI Studio key on the left to enable Gemini Live.`,
      tone: 'warn',
    };
  }
  return {
    text: `Ready via ${provider.label} (${model.modelId}). Choose Gemini Live per agent in the agent's editor.`,
    tone: 'ok',
  };
}

function groupEligibleModels(
  providers: PlannerProvider[] | null,
  models: PlannerModel[] | null,
  predicate: (model: PlannerModel, provider: PlannerProvider) => boolean,
  selectedId: string | null,
): { groups: { provider: PlannerProvider; models: PlannerModel[] }[]; eligibleCount: number } {
  const groups: { provider: PlannerProvider; models: PlannerModel[] }[] = [];
  let eligibleCount = 0;
  for (const provider of providers ?? []) {
    const providerModels = (models ?? []).filter((m) => {
      if (m.providerId !== provider.id) return false;
      const eligible = predicate(m, provider);
      if (eligible) eligibleCount += 1;
      return eligible || (selectedId !== null && m.id === selectedId);
    });
    if (providerModels.length > 0) {
      groups.push({ provider, models: providerModels });
    }
  }
  return { groups, eligibleCount };
}

export function TitleModelUsageSection({
  titleModelId,
  models,
  providers,
  disabled,
  onChange,
}: {
  titleModelId: string | null;
  models: PlannerModel[] | null;
  providers: PlannerProvider[] | null;
  disabled: boolean;
  onChange: (value: string) => void;
}): JSX.Element {
  const { groups, eligibleCount } = groupEligibleModels(
    providers,
    models,
    (m) => plannerModelHasCapability(m, 'chat'),
    titleModelId,
  );
  const disclosure = titleModelDisclosure(titleModelId, models, providers);

  return (
    <div className="planner-section" data-testid="title-model-section">
      <h3>Chat titles</h3>
      <p className="planner-row-meta" style={{ marginBottom: 10 }}>
        A new Pocket Agent chat is titled from its first line right away, then a model writes a
        short title in the background. A small, fast model is all this needs. Renaming a chat
        yourself always wins.
      </p>
      <div className="planner-field">
        <label htmlFor="planner-title-model">Title model</label>
        <select
          id="planner-title-model"
          value={titleModelId ?? ''}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">Same as the chat</option>
          {groups.map(({ provider, models: pModels }) => (
            <optgroup key={provider.id} label={provider.label}>
              {pModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      {models !== null && eligibleCount === 0 && (
        <p className="planner-usage-empty-hint" data-testid="title-model-empty-hint">
          No <code>chat</code> models yet — add one under a provider on the left.
        </p>
      )}
      {disclosure && (
        <p className="planner-row-meta" style={{ marginTop: 8 }}>
          {disclosure}
        </p>
      )}
    </div>
  );
}

export function HandwritingModelUsageSection({
  handwritingModelId,
  models,
  providers,
  disabled,
  onChange,
}: {
  handwritingModelId: string | null;
  models: PlannerModel[] | null;
  providers: PlannerProvider[] | null;
  disabled: boolean;
  onChange: (value: string) => void;
}): JSX.Element {
  const { groups, eligibleCount } = groupEligibleModels(
    providers,
    models,
    (m) =>
      plannerModelHasCapability(m, 'chat') &&
      plannerModelSupportsImages(m.modelId, m.supportsImages),
    handwritingModelId,
  );
  const disclosure = handwritingModelDisclosure(handwritingModelId, models, providers);

  return (
    <div className="planner-section" data-testid="handwriting-model-section">
      <h3>Handwriting recognition</h3>
      <p className="planner-row-meta" style={{ marginBottom: 10 }}>
        Vision-capable chat model used to transcribe handwritten ink notebook strokes into
        searchable Markdown (Claude recommended; English + Chinese supported). Recognition stays
        strictly off per vault until explicitly enabled in Vault Settings.
      </p>
      <div className="planner-field">
        <label htmlFor="planner-handwriting-model">Handwriting model</label>
        <select
          id="planner-handwriting-model"
          data-testid="planner-handwriting-model"
          value={handwritingModelId ?? ''}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">Not set (disabled)</option>
          {groups.map(({ provider, models: pModels }) => (
            <optgroup key={provider.id} label={provider.label}>
              {pModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      {models !== null && eligibleCount === 0 && (
        <p className="planner-usage-empty-hint" data-testid="handwriting-model-empty-hint">
          No vision-capable <code>chat</code> models yet — add one under a provider on the left.
        </p>
      )}
      {disclosure && (
        <p className="planner-row-meta" style={{ marginTop: 8 }} data-testid="handwriting-model-disclosure">
          {disclosure}
        </p>
      )}
    </div>
  );
}

export function ImageGenerationUsageSection({
  stickerImageModelId,
  models,
  providers,
  disabled,
  onChange,
}: {
  stickerImageModelId: string | null;
  models: PlannerModel[] | null;
  providers: PlannerProvider[] | null;
  disabled: boolean;
  onChange: (value: string) => void;
}): JSX.Element {
  const { groups, eligibleCount } = groupEligibleModels(
    providers,
    models,
    (m) => plannerModelHasCapability(m, 'image'),
    stickerImageModelId,
  );
  const disclosure = stickerImageModelDisclosure(stickerImageModelId, models, providers);

  return (
    <div className="planner-section" data-testid="sticker-image-model-section">
      <h3>Image generation &amp; editing (Stickers, generate_image, edit_image)</h3>
      <p className="planner-row-meta" style={{ marginBottom: 10 }}>
        Image model (<code>image</code> capability — Ideogram, Gemini Nano Banana / Image, or
        OpenAI-compatible) used by the sticker tray &ldquo;Generate&rdquo; tab and the{' '}
        <code>generate_sticker</code>, <code>generate_image</code>, and <code>edit_image</code>{' '}
        tools in Pocket Agent and MCP coding agents. When unset, the sticker tray can still
        generate Vector (SVG) stickers via any configured chat model.
      </p>
      <div className="planner-field">
        <label htmlFor="planner-sticker-image-model">Image generation model</label>
        <select
          id="planner-sticker-image-model"
          data-testid="planner-sticker-image-model"
          value={stickerImageModelId ?? ''}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">Not set (disabled)</option>
          {groups.map(({ provider, models: pModels }) => (
            <optgroup key={provider.id} label={provider.label}>
              {pModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      {models !== null && eligibleCount === 0 && (
        <p className="planner-usage-empty-hint" data-testid="image-model-empty-hint">
          No <code>image</code> models yet — add one under a provider on the left.
        </p>
      )}
      {disclosure && (
        <p className="planner-row-meta" style={{ marginTop: 8 }} data-testid="sticker-image-model-disclosure">
          {disclosure}
        </p>
      )}
    </div>
  );
}

export function EmbeddingsUsageSection({
  embeddingModelRowId,
  legacyBaseUrl = null,
  legacyModelId = null,
  models,
  providers,
  disabled,
  testing = false,
  testResult = null,
  onChange,
  onTest,
}: {
  embeddingModelRowId: string | null;
  legacyBaseUrl?: string | null;
  legacyModelId?: string | null;
  models: PlannerModel[] | null;
  providers: PlannerProvider[] | null;
  disabled: boolean;
  testing?: boolean;
  testResult?: TestPlannerEmbeddingResponse | null;
  onChange: (value: string) => void;
  onTest?: () => void;
}): JSX.Element {
  const { groups, eligibleCount } = groupEligibleModels(
    providers,
    models,
    (m) => plannerModelHasCapability(m, 'embedding'),
    embeddingModelRowId,
  );
  const disclosure = embeddingModelDisclosure(embeddingModelRowId, models, providers, {
    baseUrl: legacyBaseUrl,
    modelId: legacyModelId,
  });
  const canTest = Boolean(embeddingModelRowId || (legacyBaseUrl && legacyModelId));

  return (
    <div className="planner-section" data-testid="embeddings-usage-section">
      <h3>Embeddings</h3>
      <p className="planner-row-meta" style={{ marginBottom: 10 }}>
        Single shared embedding model for Pocket Agent Memory, Notes / Document workspace semantic
        search, and opt-in Chat Transcript Search (OpenAI, OpenAI-compatible, or Gemini). Optional
        — search works lexically without this.
      </p>
      <div className="planner-field">
        <label htmlFor="planner-embedding-model">Embeddings model</label>
        <select
          id="planner-embedding-model"
          data-testid="planner-embedding-model"
          value={embeddingModelRowId ?? ''}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">Not set (lexical search only)</option>
          {groups.map(({ provider, models: pModels }) => (
            <optgroup key={provider.id} label={provider.label}>
              {pModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      {models !== null && eligibleCount === 0 && (
        <p className="planner-usage-empty-hint" data-testid="embedding-model-empty-hint">
          No <code>embedding</code> models yet — add one under a provider on the left.
        </p>
      )}
      {onTest && (
        <div className="planner-inline" style={{ marginTop: 8 }}>
          <button
            type="button"
            className="planner-btn"
            disabled={disabled || testing || !canTest}
            onClick={onTest}
          >
            {testing ? 'Testing…' : 'Test embeddings'}
          </button>
          {testResult && (
            <span className={testResult.ok ? 'planner-test-ok' : 'planner-test-fail'}>
              {testResult.ok
                ? `OK (${testResult.latencyMs}ms, ${testResult.dims} dims): ${testResult.message}`
                : `Failed: ${testResult.message}`}
            </span>
          )}
        </div>
      )}
      <p
        className={
          disclosure.tone === 'warn'
            ? 'planner-status-pill planner-status-pill--warn'
            : 'planner-row-meta'
        }
        style={{ marginTop: 8 }}
        data-testid="embedding-model-disclosure"
      >
        {disclosure.text}
      </p>
    </div>
  );
}

export function VoiceUsageSection({
  voiceSttModelId,
  voiceTtsModelId,
  noteDictationSttModelId = null,
  noteDictationLanguage = '',
  noteDictationCleanupMode = 'off',
  titleModelId = null,
  models,
  providers,
  runtimeSettings,
  disabled,
  runtimeBusy,
  onChangeStt,
  onChangeTts,
  onChangeNoteDictationStt,
  onChangeNoteDictationLanguage,
  onChangeNoteDictationCleanupMode,
  onSaveRuntimeDebounced,
  onSaveRuntimeNow,
}: {
  voiceSttModelId: string | null;
  voiceTtsModelId: string | null;
  noteDictationSttModelId?: string | null;
  noteDictationLanguage?: string;
  noteDictationCleanupMode?: NoteDictationCleanupMode;
  titleModelId?: string | null;
  models: PlannerModel[] | null;
  providers: PlannerProvider[] | null;
  runtimeSettings: RuntimeSettings | undefined;
  disabled: boolean;
  runtimeBusy: (key: string) => boolean;
  onChangeStt: (value: string) => void;
  onChangeTts: (value: string) => void;
  onChangeNoteDictationStt?: (value: string) => void;
  onChangeNoteDictationLanguage?: (value: string) => void;
  onChangeNoteDictationCleanupMode?: (mode: NoteDictationCleanupMode) => void;
  onSaveRuntimeDebounced: (key: keyof UpdateSettingsRequest, value: unknown) => void;
  onSaveRuntimeNow: (key: keyof UpdateSettingsRequest, value: unknown) => void;
}): JSX.Element {
  const [dictationLanguageDraft, setDictationLanguageDraft] = useState(noteDictationLanguage);

  useEffect(() => {
    setDictationLanguageDraft(noteDictationLanguage);
  }, [noteDictationLanguage]);

  const sttPicker = groupEligibleModels(
    providers,
    models,
    (m) => plannerModelHasCapability(m, 'stt'),
    voiceSttModelId,
  );
  const noteDictationPicker = groupEligibleModels(
    providers,
    models,
    (m) => plannerModelHasCapability(m, 'stt'),
    noteDictationSttModelId,
  );
  const ttsPicker = groupEligibleModels(
    providers,
    models,
    (m) => plannerModelHasCapability(m, 'tts'),
    voiceTtsModelId,
  );

  const selectedSttModel = voiceSttModelId
    ? ((models ?? []).find((m) => m.id === voiceSttModelId) ?? null)
    : null;
  const selectedSttProvider = selectedSttModel
    ? ((providers ?? []).find((p) => p.id === selectedSttModel.providerId) ?? null)
    : null;
  const isBackedByLiveStt = selectedSttProvider?.kind === 'live-stt';

  const explicitNoteDictationModel = noteDictationSttModelId
    ? ((models ?? []).find((m) => m.id === noteDictationSttModelId) ?? null)
    : null;
  const effectiveNoteDictationModel = explicitNoteDictationModel ?? selectedSttModel;
  const effectiveNoteDictationProvider = effectiveNoteDictationModel
    ? ((providers ?? []).find((p) => p.id === effectiveNoteDictationModel.providerId) ?? null)
    : null;
  const effectiveNoteDictationMode: SttStreamingMode | null = effectiveNoteDictationModel
    ? effectiveSttStreamingMode(effectiveNoteDictationModel.sttStreamingMode)
    : null;
  const effectiveNoteDictationGrpcTarget =
    effectiveNoteDictationModel &&
    effectiveNoteDictationProvider &&
    (effectiveNoteDictationProvider.kind === 'live-stt' ||
      effectiveNoteDictationMode === 'live_stt_grpc')
      ? deriveLiveSttGrpcAddress(
          effectiveNoteDictationProvider.baseUrl,
          effectiveNoteDictationProvider.grpcUrl,
        )
      : null;

  const commitDictationLanguage = (): void => {
    const trimmed = dictationLanguageDraft.trim();
    if (trimmed !== noteDictationLanguage.trim()) {
      onChangeNoteDictationLanguage?.(trimmed);
    }
  };

  const selectedTtsModel = voiceTtsModelId
    ? ((models ?? []).find((m) => m.id === voiceTtsModelId) ?? null)
    : null;
  const selectedTtsProvider = selectedTtsModel
    ? ((providers ?? []).find((p) => p.id === selectedTtsModel.providerId) ?? null)
    : null;

  const fastCleanupModel =
    (titleModelId
      ? (models ?? []).find((m) => m.id === titleModelId && plannerModelHasCapability(m, 'chat'))
      : null) ??
    (models ?? []).find((m) => plannerModelHasCapability(m, 'chat')) ??
    null;
  const fastCleanupProvider = fastCleanupModel
    ? ((providers ?? []).find((p) => p.id === fastCleanupModel.providerId) ?? null)
    : null;

  return (
    <div className="planner-section" data-testid="voice-usage-section">
      <h3>Voice Input &amp; Talk-Back</h3>
      <p className="planner-row-meta" style={{ marginBottom: 10 }}>
        Speech-to-text and text-to-speech models used for push-to-talk dictation, live-listen voice
        turns, Page Watch audio, and spoken-summary talk-back. Test individual STT/TTS models
        directly from their provider card on the left.
      </p>

      <div className="planner-field">
        <label htmlFor="planner-voice-stt-model">Voice input (STT)</label>
        <select
          id="planner-voice-stt-model"
          data-testid="planner-voice-stt-model"
          value={voiceSttModelId ?? ''}
          disabled={disabled}
          onChange={(e) => onChangeStt(e.target.value)}
        >
          <option value="">Not set (disabled)</option>
          {sttPicker.groups.map(({ provider, models: pModels }) => (
            <optgroup key={provider.id} label={provider.label}>
              {pModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {models !== null && sttPicker.eligibleCount === 0 && (
          <p className="planner-usage-empty-hint" data-testid="voice-stt-empty-hint">
            No <code>stt</code> models yet — add a Live-STT, Audio, or OpenAI provider with an{' '}
            <code>stt</code> model on the left.
          </p>
        )}
        {isBackedByLiveStt && (
          <div
            className="planner-status-pill planner-status-pill--ok"
            data-testid="voice-live-stt-indicator"
          >
            <Icon name="mic" size={13} />
            <span>Live-STT active — word-confidence filtering enabled</span>
          </div>
        )}
        {selectedSttProvider && !isBackedByLiveStt && (
          <p className="planner-row-meta" style={{ marginTop: 6 }} data-testid="voice-stt-provider-note">
            Transcribing via {providerTargetLabel(selectedSttProvider)} (standard transcription,
            word-confidence filtering is only available on Live-STT).
          </p>
        )}
      </div>

      <div className="planner-field" style={{ marginTop: 12 }}>
        <label htmlFor="planner-voice-tts-model">Voice talk-back (TTS)</label>
        <select
          id="planner-voice-tts-model"
          data-testid="planner-voice-tts-model"
          value={voiceTtsModelId ?? ''}
          disabled={disabled}
          onChange={(e) => onChangeTts(e.target.value)}
        >
          <option value="">Not set (disabled)</option>
          {ttsPicker.groups.map(({ provider, models: pModels }) => (
            <optgroup key={provider.id} label={provider.label}>
              {pModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {models !== null && ttsPicker.eligibleCount === 0 && (
          <p className="planner-usage-empty-hint" data-testid="voice-tts-empty-hint">
            No <code>tts</code> models yet — add a Live-STT, Audio, or OpenAI provider with a{' '}
            <code>tts</code> model on the left.
          </p>
        )}
        {selectedTtsProvider && (
          <p className="planner-row-meta" style={{ marginTop: 6 }}>
            Spoken replies synthesized via {providerTargetLabel(selectedTtsProvider)}.
          </p>
        )}
      </div>

      <div className="planner-subsection-divider" data-testid="note-dictation-settings-section">
        <h4 className="planner-subsection-title">Notes Voice Dictation</h4>
        <div className="planner-field">
          <label htmlFor="planner-note-dictation-stt-model">Note dictation model</label>
          <select
            id="planner-note-dictation-stt-model"
            data-testid="planner-note-dictation-stt-model"
            value={noteDictationSttModelId ?? ''}
            disabled={disabled}
            onChange={(e) => onChangeNoteDictationStt?.(e.target.value)}
          >
            <option value="">
              Same as Voice STT{selectedSttModel ? ` (${selectedSttModel.label})` : ''}
            </option>
            {noteDictationPicker.groups.map(({ provider, models: pModels }) => (
              <optgroup key={provider.id} label={provider.label}>
                {pModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} ({STT_STREAMING_MODE_LABELS[effectiveSttStreamingMode(m.sttStreamingMode)]})
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {effectiveNoteDictationModel && effectiveNoteDictationMode ? (
            <div
              className="planner-row-meta"
              style={{ marginTop: 6 }}
              data-testid="note-dictation-transport-indicator"
            >
              Active transport:{' '}
              <span
                className="planner-stt-badge"
                data-stt-transport={effectiveNoteDictationMode}
              >
                {STT_STREAMING_MODE_LABELS[effectiveNoteDictationMode]}
              </span>
              {effectiveNoteDictationMode === 'live_stt_grpc' && effectiveNoteDictationGrpcTarget
                ? <> via <code>{effectiveNoteDictationGrpcTarget}</code></>
                : effectiveNoteDictationMode === 'openai_realtime'
                  ? ' (/v1/realtime WebSocket)'
                  : ' (/v1/audio/transcriptions HTTP)'}
              {!explicitNoteDictationModel && selectedSttModel ? ' · inherited from Voice STT' : ''}
              {effectiveNoteDictationModel.sttHasPunctuation === false ? ' · No punctuation' : ''}
              {effectiveNoteDictationModel.sttMultilingual === true ? ' · Multilingual' : ''}
              {effectiveNoteDictationModel.sttHasEou === true ? ' · EOU turn detection' : ''}
            </div>
          ) : (
            <p
              className="planner-row-meta"
              style={{ marginTop: 6 }}
              data-testid="note-dictation-transport-indicator"
            >
              No STT model assigned — pick one here or assign Voice input (STT) above.
            </p>
          )}
        </div>

        <div className="planner-field" style={{ marginTop: 10 }}>
          <label htmlFor="planner-note-dictation-language">Default dictation language</label>
          <input
            id="planner-note-dictation-language"
            data-testid="planner-note-dictation-language"
            type="text"
            list="note-dictation-language-suggestions"
            placeholder="Auto-detect (e.g. en, en-US, zh-CN)"
            value={dictationLanguageDraft}
            disabled={disabled}
            onChange={(e) => setDictationLanguageDraft(e.target.value)}
            onBlur={commitDictationLanguage}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              }
            }}
          />
          <datalist id="note-dictation-language-suggestions">
            {NOTE_DICTATION_LANGUAGE_SUGGESTIONS.map((lang) => (
              <option key={lang} value={lang} />
            ))}
          </datalist>
          <span className="planner-row-meta">
            ISO-639-1 or BCP-47 tag (leave blank for automatic language detection).
          </span>
        </div>

        <div className="planner-field" style={{ marginTop: 10 }}>
          <label htmlFor="planner-note-dictation-cleanup-mode">Dictation LLM cleanup</label>
          <select
            id="planner-note-dictation-cleanup-mode"
            data-testid="planner-note-dictation-cleanup-mode"
            value={noteDictationCleanupMode}
            disabled={disabled}
            onChange={(e) =>
              onChangeNoteDictationCleanupMode?.(e.target.value as NoteDictationCleanupMode)
            }
          >
            <option value="off">Off (raw STT only — private, default)</option>
            <option value="on-stop">On stop (clean up once after stopping dictation)</option>
            <option value="live">Live (rolling background cleanup while dictating)</option>
          </select>
          <p
            className="planner-row-meta"
            style={{ marginTop: 6 }}
            data-testid="note-dictation-cleanup-disclosure"
          >
            {noteDictationCleanupMode === 'off' ? (
              <>
                Off by default so local speech-to-text never silently sends private notes to an
                LLM. Individual vaults can override this in Vault Settings, or you can invoke
                one-off Clean up from the dictation bar when a vault allows it.
              </>
            ) : fastCleanupModel ? (
              <>
                Uses fast chat model <strong>{fastCleanupModel.label}</strong> via{' '}
                {providerTargetLabel(fastCleanupProvider ?? undefined)} to fix ASR typos, homophones,
                punctuation, and fillers using bounded surrounding note context (title, heading,
                up to 400 chars preceding text, local note terms). Vaults locked to{' '}
                <strong>Off</strong> in Vault Settings never send dictated text to an LLM; text is
                never logged.
              </>
            ) : (
              <>
                No chat-capable AI model is configured yet — add a <code>chat</code> model on the
                left before cleanup can run. Vaults locked to <strong>Off</strong> in Vault
                Settings remain strictly private.
              </>
            )}
          </p>
        </div>
      </div>

      <div style={{ marginTop: 12 }}>
        {!runtimeSettings ? (
          <div className="spinner">Loading…</div>
        ) : (
          <div>
            <NumberRow
              label="Live-listen sensitivity"
              help="1 (least sensitive — needs louder, clearer speech) to 10 (most sensitive — picks up quieter speech). 5 is the original, unconfigurable default."
              value={runtimeSettings.voiceTurnSensitivity}
              min={1}
              max={10}
              busy={runtimeBusy('voiceTurnSensitivity')}
              onChange={(v) => onSaveRuntimeDebounced('voiceTurnSensitivity', v)}
            />
            <NumberRow
              label="Live-listen silence before turn ends"
              unit="ms"
              help="How long the mic must stay quiet before live-listen mode treats what you said as finished and sends it. Lower ends a turn sooner but risks cutting off a mid-sentence pause."
              value={runtimeSettings.voiceTurnSilenceMs}
              min={200}
              max={3000}
              busy={runtimeBusy('voiceTurnSilenceMs')}
              onChange={(v) => onSaveRuntimeDebounced('voiceTurnSilenceMs', v)}
            />
            <BoolRow
              label="Spoken summary for talk-back"
              help="Asks the agent to open a voice turn with a short, spoken-friendly summary that talk-back reads instead of the written reply. Code blocks, file paths and URLs are left out of speech either way — turning this off only stops the request being added to your prompt."
              checked={runtimeSettings.voiceSpokenSummaryEnabled}
              busy={runtimeBusy('voiceSpokenSummaryEnabled')}
              onChange={(v) => onSaveRuntimeNow('voiceSpokenSummaryEnabled', v)}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export function GeminiLiveUsageSection({
  geminiLiveModelId,
  geminiLiveSettings,
  models,
  providers,
  disabled,
  onChangeModel,
  onSaveLiveSettings,
}: {
  geminiLiveModelId: string | null;
  geminiLiveSettings: GeminiLiveSettingsDto | null;
  models: PlannerModel[] | null;
  providers: PlannerProvider[] | null;
  disabled: boolean;
  onChangeModel: (value: string) => void;
  onSaveLiveSettings: (patch: UpdateGeminiLiveSettingsRequest) => void;
}): JSX.Element {
  const [voiceInput, setVoiceInput] = useState(geminiLiveSettings?.voice ?? '');
  const [idleInput, setIdleInput] = useState(
    String(geminiLiveSettings?.idleMinutes ?? DEFAULT_GEMINI_LIVE_IDLE_MINUTES),
  );

  useEffect(() => {
    setVoiceInput(geminiLiveSettings?.voice ?? '');
    setIdleInput(String(geminiLiveSettings?.idleMinutes ?? DEFAULT_GEMINI_LIVE_IDLE_MINUTES));
  }, [geminiLiveSettings?.voice, geminiLiveSettings?.idleMinutes]);

  const { groups, eligibleCount } = groupEligibleModels(
    providers,
    models,
    (m, p) => p.kind === 'gemini' && plannerModelHasCapability(m, 'live'),
    geminiLiveModelId,
  );
  const disclosure = geminiLiveModelDisclosure(
    geminiLiveModelId,
    models,
    providers,
    geminiLiveSettings,
  );

  return (
    <div className="planner-section" data-testid="gemini-live-usage-section">
      <h3>Realtime Voice (Gemini Live)</h3>
      <p className="planner-row-meta" style={{ marginBottom: 10 }}>
        Google&apos;s Gemini Live hears you directly, answers out loud with native barge-in, and
        calls the agent&apos;s tools through the approval gate here. Uses the API key stored on the
        selected Gemini (Google AI Studio) provider — the browser only ever receives a single-use,
        short-lived token. Voice, the conversation, and tool results are sent to Google while live
        mode is on, and Gemini bills audio for as long as the mic is open.
      </p>

      <div className="planner-field">
        <label htmlFor="planner-gemini-live-model">Gemini Live model</label>
        <select
          id="planner-gemini-live-model"
          data-testid="planner-gemini-live-model"
          value={geminiLiveModelId ?? ''}
          disabled={disabled}
          onChange={(e) => onChangeModel(e.target.value)}
        >
          <option value="">Not set (disabled)</option>
          {groups.map(({ provider, models: pModels }) => (
            <optgroup key={provider.id} label={provider.label}>
              {pModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      {models !== null && eligibleCount === 0 && (
        <p className="planner-usage-empty-hint" data-testid="gemini-live-empty-hint">
          No <code>live</code> models on a Gemini provider yet — add a Gemini (Google AI Studio)
          provider with a <code>live</code> model on the left.
        </p>
      )}
      <p
        className={
          disclosure.tone === 'ok'
            ? 'planner-status-pill planner-status-pill--ok'
            : disclosure.tone === 'warn'
              ? 'planner-status-pill planner-status-pill--warn'
              : 'planner-row-meta'
        }
        style={{ marginTop: 8, marginBottom: 10 }}
        data-testid="gemini-live-disclosure"
      >
        {disclosure.text}
      </p>

      <div className="planner-field-row" style={{ marginTop: 8 }}>
        <div className="planner-field">
          <label htmlFor="planner-gemini-voice">Prebuilt voice</label>
          <input
            id="planner-gemini-voice"
            type="text"
            list="gemini-live-prebuilt-voices"
            placeholder="Model default (e.g. Puck, Kore, Charon)"
            value={voiceInput}
            disabled={disabled}
            onChange={(e) => setVoiceInput(e.target.value)}
            onBlur={() => {
              const next = voiceInput.trim() || null;
              if (next !== (geminiLiveSettings?.voice ?? null)) {
                onSaveLiveSettings({ voice: next });
              }
            }}
          />
          <datalist id="gemini-live-prebuilt-voices">
            {GEMINI_LIVE_PREBUILT_VOICES.map((voiceName) => (
              <option key={voiceName} value={voiceName} />
            ))}
          </datalist>
        </div>
        <div className="planner-field">
          <label htmlFor="planner-gemini-idle">Idle auto-off (minutes, 0 = never)</label>
          <input
            id="planner-gemini-idle"
            type="number"
            min={0}
            max={120}
            value={idleInput}
            disabled={disabled}
            onChange={(e) => setIdleInput(e.target.value)}
            onBlur={() => {
              const n = Number(idleInput);
              if (
                Number.isInteger(n) &&
                n >= 0 &&
                n <= 120 &&
                n !== (geminiLiveSettings?.idleMinutes ?? DEFAULT_GEMINI_LIVE_IDLE_MINUTES)
              ) {
                onSaveLiveSettings({ idleMinutes: n });
              } else if (geminiLiveSettings) {
                setIdleInput(String(geminiLiveSettings.idleMinutes));
              }
            }}
          />
        </div>
      </div>
    </div>
  );
}

function NumberRow({
  label,
  help,
  unit,
  value,
  min,
  max,
  step,
  busy,
  onChange,
}: {
  label: string;
  help?: string;
  unit?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  busy: boolean;
  onChange: (value: number) => void;
}): JSX.Element {
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-info">
          <label className="settings-row-label">
            {label}
            {unit && <span className="settings-unit">({unit})</span>}
          </label>
          {help && <p className="transport-hint">{help}</p>}
        </div>
        <div className="settings-row-control settings-number-control">
          <input
            type="number"
            className="settings-input settings-number-input"
            value={value}
            min={min}
            max={max}
            step={step ?? 1}
            disabled={busy}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, Math.round(n))));
            }}
          />
        </div>
      </div>
    </div>
  );
}

function BoolRow({
  label,
  help,
  checked,
  busy,
  onChange,
}: {
  label: string;
  help?: string;
  checked: boolean;
  busy: boolean;
  onChange: (value: boolean) => void;
}): JSX.Element {
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-info">
          <label className="settings-row-label">{label}</label>
          {help && <p className="transport-hint">{help}</p>}
        </div>
        <div className="settings-row-control">
          <label className="switch">
            <input
              type="checkbox"
              checked={checked}
              disabled={busy}
              onChange={(e) => onChange(e.target.checked)}
            />
            <span className="switch-track" />
          </label>
        </div>
      </div>
    </div>
  );
}
