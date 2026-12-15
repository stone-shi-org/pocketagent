import {
  PLANNER_MODEL_CAPABILITIES,
  type PlannerModelCapability,
} from '@pocketagent/protocol';

const VALID_CAPABILITIES = new Set<string>(PLANNER_MODEL_CAPABILITIES);

const DEDICATED_GEMINI_IMAGE_MODEL_RE =
  /(?:^|[-_/])(imagen|nano-banana|image-generation|image)(?:$|[-_/0-9])/;
const DEDICATED_GEMINI_AUDIO_OUTPUT_MODEL_RE = /(?:^|[-_/])(tts|lyria)(?:$|[-_/0-9])/;

const STT_MODEL_ID_RE =
  /(?:^|[-_./])(whisper|transcribe|transcription|asr|stt|realtime[-_]eou)(?:$|[-_./0-9])/;
const TTS_MODEL_ID_RE =
  /(?:^|[-_./])(tts|kokoro|piper|speech|lyria)(?:$|[-_./0-9])/;

/**
 * PA-305: Infers specific audio sub-capabilities (`stt` vs `tts`) from a model
 * ID without falling back to both. Returns `[]` when neither pattern matches.
 */
export function inferAudioCapabilitiesFromModelId(modelId: string): ('stt' | 'tts')[] {
  const bare = modelId.trim().toLowerCase().replace(/^.*\//, '');
  if (!bare) return [];

  const found: ('stt' | 'tts')[] = [];
  if (
    STT_MODEL_ID_RE.test(bare) ||
    bare.includes('realtime_eou') ||
    bare.includes('realtime-eou') ||
    bare.includes('whisper') ||
    bare.includes('transcribe')
  ) {
    found.push('stt');
  }
  if (
    TTS_MODEL_ID_RE.test(bare) ||
    bare.startsWith('tts-') ||
    bare.startsWith('gpt-4o-mini-tts') ||
    bare.includes('kokoro') ||
    bare.includes('piper')
  ) {
    found.push('tts');
  }
  return found;
}

/**
 * Deduplicates and orders capability tags in canonical `PLANNER_MODEL_CAPABILITIES`
 * order so discovery chips and stored badges stay consistent.
 *
 * PA-305: Legacy `'audio'` entries are expanded to `'stt'` / `'tts'` using
 * model-ID heuristics when `modelId` is supplied, falling back to `['stt', 'tts']`.
 */
export function normalizeCapabilities(
  caps: readonly string[],
  modelId?: string,
): PlannerModelCapability[] {
  const seen = new Set<PlannerModelCapability>();
  for (const raw of caps) {
    if (raw === 'audio') {
      const inferred = modelId ? inferAudioCapabilitiesFromModelId(modelId) : [];
      if (inferred.length > 0) {
        for (const cap of inferred) seen.add(cap);
      } else {
        seen.add('stt');
        seen.add('tts');
      }
    } else if (VALID_CAPABILITIES.has(raw)) {
      seen.add(raw as PlannerModelCapability);
    }
  }
  return PLANNER_MODEL_CAPABILITIES.filter((cap) => seen.has(cap));
}

/**
 * PA-253 / PA-305: Derives capability tags for a native Gemini model from its
 * `supportedGenerationMethods` array returned by `GET /v1beta/models`.
 *
 * Explicit method mapping:
 * - `generateContent` / `streamGenerateContent` -> `chat` (except for dedicated
 *   image-generation / TTS models such as `nano-banana*`, `gemini-*-image*`,
 *   `imagen-*`, `*-tts`, and `lyria*` that use `:generateContent` as their transport)
 * - `embedContent` / `batchEmbedContents` / `embedText` / `asyncBatchEmbedContent` -> `embedding`
 * - `bidiGenerateContent` -> `live`
 * - `predict` / `predictLongRunning` / `generateImages` / `generateImage` -> `image`
 *
 * Also adds specialized `image` / `stt` / `tts` hints from the model ID without
 * falsely tagging embedding-only, live-only, image-only, or TTS-only models as `chat`.
 */
export function deriveGeminiModelCapabilities(
  supportedGenerationMethods: readonly string[] | undefined,
  modelId: string,
): PlannerModelCapability[] {
  const found: PlannerModelCapability[] = [];
  const bare = modelId.trim().toLowerCase().replace(/^models\//, '');
  const isDedicatedImageModel = DEDICATED_GEMINI_IMAGE_MODEL_RE.test(bare);
  const isDedicatedAudioOutputModel = DEDICATED_GEMINI_AUDIO_OUTPUT_MODEL_RE.test(bare);

  if (Array.isArray(supportedGenerationMethods) && supportedGenerationMethods.length > 0) {
    for (const rawMethod of supportedGenerationMethods) {
      const method = rawMethod.trim().toLowerCase();
      if (method === 'generatecontent' || method === 'streamgeneratecontent') {
        if (!isDedicatedImageModel && !isDedicatedAudioOutputModel) {
          found.push('chat');
        }
      } else if (
        method === 'embedcontent' ||
        method === 'batchembedcontents' ||
        method === 'embedtext' ||
        method === 'asyncbatchembedcontent'
      ) {
        found.push('embedding');
      } else if (method === 'bidigeneratecontent') {
        found.push('live');
      } else if (
        method === 'predict' ||
        method === 'predictlongrunning' ||
        method === 'generateimages' ||
        method === 'generateimage'
      ) {
        found.push('image');
      }
    }

    // Add specialized modality tags suggested by the model name alongside
    // method-derived capabilities (never adds `chat` if `generateContent` wasn't listed).
    if (isDedicatedImageModel) {
      found.push('image');
    }
    for (const audioCap of inferAudioCapabilitiesFromModelId(bare)) {
      found.push(audioCap);
    }

    return normalizeCapabilities(found, bare);
  }

  return inferCapabilitiesFromModelId(modelId);
}

/**
 * PA-253 / PA-305: Lightweight model-ID capability heuristic for endpoints whose
 * `/v1/models` does not return explicit capability metadata (e.g. OmniRoute,
 * OpenAI-compatible gateways, local vLLM/llama.cpp).
 */
export function inferCapabilitiesFromModelId(modelId: string): PlannerModelCapability[] {
  const bare = modelId.trim().toLowerCase().replace(/^.*\//, '');
  if (!bare) return ['chat'];

  const found: PlannerModelCapability[] = [];

  if (
    /(?:^|[-_.])(embed|embedding|embeddings|bge|e5|gte|rerank|reranker)(?:$|[-_.0-9])/.test(bare) ||
    bare.includes('embedding') ||
    bare.startsWith('text-embedding') ||
    bare.startsWith('bge-') ||
    bare.startsWith('nomic-embed') ||
    bare.startsWith('mxbai-embed')
  ) {
    found.push('embedding');
  }

  // Exclude `realtime_eou` / `realtime-eou` ASR models from the `live` heuristic.
  if (/(?:^|[-_.])(live|realtime(?![-_.]eou))(?:$|[-_.0-9])/.test(bare)) {
    found.push('live');
  }

  if (
    /(?:^|[-_.])(imagen|ideogram|nano-banana|dall-e|dalle|flux|sdxl|stable-diffusion|midjourney|gpt-image|qwen-image|z-image|flash-image|pro-image|image-generation)(?:$|[-_.0-9])/.test(
      bare,
    ) ||
    /(?:^|[-_.])image(?:$|[-_.](?:preview|exp|turbo|edit|mini|pro|v?\d))/.test(bare)
  ) {
    found.push('image');
  }

  for (const audioCap of inferAudioCapabilitiesFromModelId(bare)) {
    found.push(audioCap);
  }

  if (found.length > 0) {
    return normalizeCapabilities(found, bare);
  }
  return ['chat'];
}

/**
 * PA-253 / PA-305: Extracts capability tags from an OpenAI-compatible `/v1/models`
 * entry when upstream metadata is present, falling back to `inferCapabilitiesFromModelId`.
 */
export function inferCapabilitiesFromOpenAiModelEntry(
  entry: Record<string, unknown>,
  modelId: string,
): PlannerModelCapability[] {
  const found: string[] = [];

  // 1. Gemini-style `supportedGenerationMethods` or snake_case `supported_generation_methods`
  const rawMethods = Array.isArray(entry.supportedGenerationMethods)
    ? entry.supportedGenerationMethods
    : Array.isArray(entry.supported_generation_methods)
      ? entry.supported_generation_methods
      : null;
  if (rawMethods) {
    const stringMethods = rawMethods.filter((m): m is string => typeof m === 'string');
    if (stringMethods.length > 0) {
      return deriveGeminiModelCapabilities(stringMethods, modelId);
    }
  }

  // 2. Explicit `capabilities` array or boolean map (e.g. OpenRouter / LiteLLM / Ollama)
  const rawCaps = entry.capabilities;
  if (Array.isArray(rawCaps)) {
    for (const item of rawCaps) {
      if (typeof item !== 'string') continue;
      const lower = item.trim().toLowerCase();
      if (lower === 'chat' || lower === 'completion' || lower === 'completions' || lower === 'text') {
        found.push('chat');
      } else if (lower === 'embedding' || lower === 'embeddings') {
        found.push('embedding');
      } else if (lower === 'live' || lower === 'realtime') {
        found.push('live');
      } else if (lower === 'image' || lower === 'image_generation' || lower === 'images') {
        found.push('image');
      } else if (
        lower === 'stt' ||
        lower === 'asr' ||
        lower === 'transcribe' ||
        lower === 'transcription' ||
        lower === 'audio_transcription'
      ) {
        found.push('stt');
      } else if (lower === 'tts' || lower === 'speech' || lower === 'audio_speech') {
        found.push('tts');
      } else if (lower === 'audio') {
        found.push('audio');
      }
    }
  } else if (rawCaps && typeof rawCaps === 'object') {
    const capObj = rawCaps as Record<string, unknown>;
    if (capObj.chat === true || capObj.completion === true || capObj.completions === true) {
      found.push('chat');
    }
    if (capObj.embedding === true || capObj.embeddings === true) {
      found.push('embedding');
    }
    if (capObj.live === true || capObj.realtime === true) {
      found.push('live');
    }
    if (capObj.image === true || capObj.image_generation === true || capObj.images === true) {
      found.push('image');
    }
    if (
      capObj.stt === true ||
      capObj.asr === true ||
      capObj.transcribe === true ||
      capObj.transcription === true
    ) {
      found.push('stt');
    }
    if (capObj.tts === true || capObj.speech === true) {
      found.push('tts');
    }
    if (capObj.audio === true) {
      found.push('audio');
    }
  }

  // 3. Explicit `mode` or `type` string (LiteLLM / live-stt / custom gateways)
  for (const field of [entry.mode, entry.type]) {
    if (typeof field !== 'string') continue;
    const lower = field.trim().toLowerCase();
    if (lower === 'chat' || lower === 'completion') found.push('chat');
    else if (lower === 'embedding' || lower === 'embeddings') found.push('embedding');
    else if (lower === 'realtime' || lower === 'live') found.push('live');
    else if (lower === 'image_generation' || lower === 'image') found.push('image');
    else if (
      lower === 'audio_transcription' ||
      lower === 'stt' ||
      lower === 'asr' ||
      lower === 'transcription'
    ) {
      found.push('stt');
    } else if (lower === 'audio_speech' || lower === 'tts' || lower === 'speech') {
      found.push('tts');
    } else if (lower === 'audio') {
      found.push('audio');
    }
  }

  if (found.length > 0) {
    return normalizeCapabilities(found, modelId);
  }
  return inferCapabilitiesFromModelId(modelId);
}
