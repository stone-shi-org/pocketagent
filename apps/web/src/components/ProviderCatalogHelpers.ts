import {
  ANTHROPIC_PROVIDER_DEFAULTS,
  DEEPSEEK_PROVIDER_DEFAULTS,
  GEMINI_PROVIDER_DEFAULTS,
  IDEOGRAM_PROVIDER_DEFAULTS,
  OPENAI_PROVIDER_DEFAULTS,
  OPENCODE_GO_PROVIDER_DEFAULTS,
  OPENCODE_ZEN_PROVIDER_DEFAULTS,
  isAudioProviderKind,
  isImageProviderKind,
  isSubscriptionProviderKind,
  plannerModelHasCapability,
  type PlannerModel,
  type PlannerModelCapability,
  type PlannerProvider,
  type PlannerProviderKind,
} from '@pocketagent/protocol';

export type ProviderFilterCategory = 'all' | 'llm' | 'image' | 'voice' | 'subscriptions';

export const PROVIDER_FILTER_OPTIONS: readonly {
  readonly id: ProviderFilterCategory;
  readonly label: string;
}[] = [
  { id: 'all', label: 'All' },
  { id: 'llm', label: 'LLM' },
  { id: 'image', label: 'Image' },
  { id: 'voice', label: 'Voice' },
  { id: 'subscriptions', label: 'Subscriptions' },
];

export interface ProviderKindOption {
  readonly kind: PlannerProviderKind;
  readonly label: string;
}

export interface ProviderKindOptGroup {
  readonly label: string;
  readonly options: readonly ProviderKindOption[];
}

/**
 * PA-307: Categorized provider kinds for the Add Provider `<select>` `<optgroup>`s.
 */
export const PROVIDER_KIND_GROUPS: readonly ProviderKindOptGroup[] = [
  {
    label: 'Official APIs',
    options: [
      { kind: 'openai', label: 'OpenAI' },
      { kind: 'anthropic', label: 'Anthropic' },
      { kind: 'gemini', label: 'Gemini (Google AI Studio)' },
    ],
  },
  {
    label: 'Compatible & Preset APIs',
    options: [
      { kind: 'openai-compatible', label: 'OpenAI / Anthropic Compatible' },
      { kind: 'deepseek', label: 'DeepSeek' },
      { kind: 'opencode-zen', label: 'OpenCode Zen' },
      { kind: 'opencode-go', label: 'OpenCode Go' },
    ],
  },
  {
    label: 'Subscriptions',
    options: [
      { kind: 'claude-oauth', label: 'Claude' },
      { kind: 'codex-oauth', label: 'Codex (ChatGPT)' },
      { kind: 'antigravity-oauth', label: 'Antigravity (Google)' },
    ],
  },
  {
    label: 'Audio & Voice',
    options: [
      { kind: 'live-stt', label: 'Live-STT (Self-hosted)' },
      { kind: 'audio-openai', label: 'Audio STT / TTS (OpenAI-compatible)' },
    ],
  },
  {
    label: 'Image',
    options: [
      { kind: 'ideogram', label: 'Ideogram (Official API)' },
      { kind: 'image-openai', label: 'Image Generation (OpenAI-compatible)' },
    ],
  },
];

export const GEMINI_LIVE_PREBUILT_VOICES: readonly string[] = [
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Aoede',
  'Leda',
  'Orus',
  'Zephyr',
];

/**
 * PA-307: Single-purpose providers (`live-stt`, `audio-openai`, `image-openai`)
 * hide LLM-specific fields (endpoint toggles, reasoning effort, context window,
 * prompt caching, vision/PDF flags, per-1M-token pricing).
 */
export function isSinglePurposeProviderKind(
  kind: PlannerProviderKind | string | null | undefined,
): boolean {
  return isAudioProviderKind(kind) || isImageProviderKind(kind);
}

/**
 * Mirrors `CreatePlannerProviderRequest.superRefine`: custom/self-hosted kinds
 * require an explicit Base URL on create, whereas official/preset/subscription
 * kinds have a built-in default endpoint.
 */
export function providerKindRequiresBaseUrl(kind: PlannerProviderKind): boolean {
  return (
    kind === 'openai-compatible' ||
    kind === 'live-stt' ||
    kind === 'audio-openai' ||
    kind === 'image-openai'
  );
}

export interface ProviderKindUiDefaults {
  readonly label: string;
  readonly labelPlaceholder: string;
  readonly baseUrl: string;
  readonly baseUrlPlaceholder: string;
  readonly apiKeyLabel: string;
  readonly apiKeyPlaceholder: string;
  readonly modelIdPlaceholder: string;
  readonly helperText: string | null;
}

export function providerKindDefaults(kind: PlannerProviderKind): ProviderKindUiDefaults {
  switch (kind) {
    case 'openai':
      return {
        label: OPENAI_PROVIDER_DEFAULTS.label,
        labelPlaceholder: `e.g. ${OPENAI_PROVIDER_DEFAULTS.label}`,
        baseUrl: OPENAI_PROVIDER_DEFAULTS.baseUrl,
        baseUrlPlaceholder: OPENAI_PROVIDER_DEFAULTS.baseUrl,
        apiKeyLabel: 'API key (write-only)',
        apiKeyPlaceholder: 'sk-…',
        modelIdPlaceholder: 'Model id, e.g. gpt-5.4-mini',
        helperText: 'Official OpenAI API — supports chat, embeddings, image generation, STT, and TTS models.',
      };
    case 'anthropic':
      return {
        label: ANTHROPIC_PROVIDER_DEFAULTS.label,
        labelPlaceholder: `e.g. ${ANTHROPIC_PROVIDER_DEFAULTS.label}`,
        baseUrl: ANTHROPIC_PROVIDER_DEFAULTS.baseUrl,
        baseUrlPlaceholder: ANTHROPIC_PROVIDER_DEFAULTS.baseUrl,
        apiKeyLabel: 'API key (write-only)',
        apiKeyPlaceholder: 'sk-ant-…',
        modelIdPlaceholder: 'Model id, e.g. claude-sonnet-4-6',
        helperText: 'Official Anthropic Messages API.',
      };
    case 'gemini':
      return {
        label: GEMINI_PROVIDER_DEFAULTS.label,
        labelPlaceholder: `e.g. ${GEMINI_PROVIDER_DEFAULTS.label}`,
        baseUrl: GEMINI_PROVIDER_DEFAULTS.baseUrl,
        baseUrlPlaceholder: GEMINI_PROVIDER_DEFAULTS.baseUrl,
        apiKeyLabel: 'API key (write-only)',
        apiKeyPlaceholder: 'AIza…',
        modelIdPlaceholder: 'Model id, e.g. gemini-2.5-flash-lite',
        helperText: 'Native Google AI Studio REST API — one key enables Chat, Image, Embeddings, and Gemini Live.',
      };
    case 'deepseek':
      return {
        label: DEEPSEEK_PROVIDER_DEFAULTS.label,
        labelPlaceholder: 'e.g. DeepSeek',
        baseUrl: DEEPSEEK_PROVIDER_DEFAULTS.baseUrl,
        baseUrlPlaceholder: DEEPSEEK_PROVIDER_DEFAULTS.baseUrl,
        apiKeyLabel: 'API key (optional, write-only)',
        apiKeyPlaceholder: 'sk-…',
        modelIdPlaceholder: 'Model id, e.g. deepseek-v4-flash',
        helperText: null,
      };
    case 'opencode-zen':
      return {
        label: OPENCODE_ZEN_PROVIDER_DEFAULTS.label,
        labelPlaceholder: 'e.g. OpenCode Zen',
        baseUrl: OPENCODE_ZEN_PROVIDER_DEFAULTS.baseUrl,
        baseUrlPlaceholder: OPENCODE_ZEN_PROVIDER_DEFAULTS.baseUrl,
        apiKeyLabel: 'API key (optional, write-only)',
        apiKeyPlaceholder: 'sk-…',
        modelIdPlaceholder: 'Model id, e.g. claude-sonnet-4-6',
        helperText: null,
      };
    case 'opencode-go':
      return {
        label: OPENCODE_GO_PROVIDER_DEFAULTS.label,
        labelPlaceholder: 'e.g. OpenCode Go',
        baseUrl: OPENCODE_GO_PROVIDER_DEFAULTS.baseUrl,
        baseUrlPlaceholder: OPENCODE_GO_PROVIDER_DEFAULTS.baseUrl,
        apiKeyLabel: 'API key (optional, write-only)',
        apiKeyPlaceholder: 'sk-…',
        modelIdPlaceholder: 'Model id, e.g. glm-5.1',
        helperText: null,
      };
    case 'live-stt':
      return {
        label: 'Live-STT',
        labelPlaceholder: 'e.g. Live-STT (Local)',
        baseUrl: '',
        baseUrlPlaceholder: 'http://10.100.0.50:8000',
        apiKeyLabel: 'API key (optional — self-hosted live-stt usually needs no key)',
        apiKeyPlaceholder: 'Optional',
        modelIdPlaceholder: 'Model id, e.g. whisper-large-v3-turbo-q8_0 or kokoro-82m-v1',
        helperText:
          'Self-hosted live-stt server for STT (with word-confidence filtering) and TTS. Query models after creating to discover available ASR/TTS models.',
      };
    case 'audio-openai':
      return {
        label: 'Audio Server',
        labelPlaceholder: 'e.g. Local Whisper / Kokoro',
        baseUrl: '',
        baseUrlPlaceholder: 'http://localhost:8000/v1',
        apiKeyLabel: 'API key (optional, write-only)',
        apiKeyPlaceholder: 'Optional / sk-…',
        modelIdPlaceholder: 'Model id, e.g. whisper-1 or tts-1',
        helperText:
          'OpenAI-compatible audio endpoint (/v1/audio/transcriptions and /v1/audio/speech) for STT and/or TTS.',
      };
    case 'ideogram':
      return {
        label: IDEOGRAM_PROVIDER_DEFAULTS.label,
        labelPlaceholder: `e.g. ${IDEOGRAM_PROVIDER_DEFAULTS.label}`,
        baseUrl: IDEOGRAM_PROVIDER_DEFAULTS.baseUrl,
        baseUrlPlaceholder: IDEOGRAM_PROVIDER_DEFAULTS.baseUrl,
        apiKeyLabel: 'API key (write-only)',
        apiKeyPlaceholder: 'Ideogram Api-Key…',
        modelIdPlaceholder: 'Model id, e.g. ideogram-4-6',
        helperText:
          'Official Ideogram REST API (Api-Key auth) — supports image generation and Precise Edit (edit_image) with optional masks and reference images.',
      };
    case 'image-openai':
      return {
        label: 'Image Server',
        labelPlaceholder: 'e.g. Local FLUX / DALL-E Gateway',
        baseUrl: '',
        baseUrlPlaceholder: 'http://localhost:7860/v1',
        apiKeyLabel: 'API key (optional, write-only)',
        apiKeyPlaceholder: 'Optional / sk-…',
        modelIdPlaceholder: 'Model id, e.g. gpt-image-1 or flux-dev',
        helperText: 'OpenAI-compatible image generation endpoint (/v1/images/generations).',
      };
    case 'claude-oauth':
      return {
        label: 'Claude Subscription',
        labelPlaceholder: 'e.g. Claude Subscription',
        baseUrl: '',
        baseUrlPlaceholder: 'https://api.anthropic.com',
        apiKeyLabel: 'Setup token',
        apiKeyPlaceholder: '',
        modelIdPlaceholder: 'Model id, e.g. claude-sonnet-4-6',
        helperText: null,
      };
    case 'codex-oauth':
      return {
        label: 'Codex Subscription',
        labelPlaceholder: 'e.g. Codex Subscription',
        baseUrl: '',
        baseUrlPlaceholder: 'https://chatgpt.com/backend-api',
        apiKeyLabel: 'Credential',
        apiKeyPlaceholder: '',
        modelIdPlaceholder: 'Model id, e.g. gpt-5.4',
        helperText: null,
      };
    case 'antigravity-oauth':
      return {
        label: 'Antigravity Subscription',
        labelPlaceholder: 'e.g. Antigravity Subscription',
        baseUrl: '',
        baseUrlPlaceholder: '',
        apiKeyLabel: 'Credential',
        apiKeyPlaceholder: '',
        modelIdPlaceholder: 'Model id, e.g. gemini-3.1-pro-high',
        helperText: null,
      };
    case 'openai-compatible':
    default:
      return {
        label: '',
        labelPlaceholder: 'e.g. OpenRouter, OmniRoute, Local vLLM',
        baseUrl: '',
        baseUrlPlaceholder: 'https://openrouter.ai/api/v1',
        apiKeyLabel: 'API key (optional, write-only)',
        apiKeyPlaceholder: 'sk-…',
        modelIdPlaceholder: 'Model id, e.g. gpt-4o-mini',
        helperText: null,
      };
  }
}

/**
 * PA-307: Evaluates whether a provider matches the selected catalog filter pill.
 * A multi-capability provider (e.g. Gemini or OpenAI with chat + image + voice
 * models) appears under each matching filter so users can always find it.
 */
export function providerMatchesFilter(
  provider: Pick<PlannerProvider, 'kind'>,
  providerModels: readonly PlannerModel[],
  filter: ProviderFilterCategory,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'subscriptions':
      return isSubscriptionProviderKind(provider.kind);
    case 'image':
      return (
        isImageProviderKind(provider.kind) ||
        providerModels.some((m) => plannerModelHasCapability(m, 'image'))
      );
    case 'voice':
      return (
        isAudioProviderKind(provider.kind) ||
        providerModels.some(
          (m) =>
            plannerModelHasCapability(m, 'stt') ||
            plannerModelHasCapability(m, 'tts') ||
            plannerModelHasCapability(m, 'live'),
        )
      );
    case 'llm':
      if (isSubscriptionProviderKind(provider.kind)) return false;
      if (isSinglePurposeProviderKind(provider.kind)) {
        return providerModels.some(
          (m) =>
            plannerModelHasCapability(m, 'chat') || plannerModelHasCapability(m, 'embedding'),
        );
      }
      return true;
  }
}

const CLIENT_STT_HINT_RE =
  /(?:^|[-_./])(whisper|transcribe|transcription|asr|stt|realtime[-_]eou|parakeet)(?:$|[-_./0-9])/;
const CLIENT_TTS_HINT_RE = /(?:^|[-_./])(tts|kokoro|piper|speech|lyria)(?:$|[-_./0-9])/;

export type AudioModelRole = 'stt' | 'tts' | 'both';

export function inferAudioRoleFromModelId(modelId: string): AudioModelRole | null {
  const bare = modelId.trim().toLowerCase().replace(/^.*\//, '');
  if (!bare) return null;
  const isStt =
    CLIENT_STT_HINT_RE.test(bare) ||
    bare.includes('whisper') ||
    bare.includes('transcribe') ||
    bare.includes('realtime_eou') ||
    bare.includes('realtime-eou');
  const isTts =
    CLIENT_TTS_HINT_RE.test(bare) ||
    bare.startsWith('tts-') ||
    bare.includes('kokoro') ||
    bare.includes('piper');
  if (isStt && isTts) return 'both';
  if (isStt) return 'stt';
  if (isTts) return 'tts';
  return null;
}

/**
 * PA-307: Computes default capabilities when manually adding a model to a
 * provider without a discovery metadata match.
 */
export function defaultCapabilitiesForNewModel(
  providerKind: PlannerProviderKind,
  modelId: string,
  audioRole?: AudioModelRole,
): PlannerModelCapability[] | undefined {
  if (isImageProviderKind(providerKind)) {
    return ['image'];
  }
  if (isAudioProviderKind(providerKind)) {
    const resolvedRole = audioRole ?? inferAudioRoleFromModelId(modelId) ?? 'stt';
    if (resolvedRole === 'both') return ['stt', 'tts'];
    return [resolvedRole];
  }
  return undefined;
}
