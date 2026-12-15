/**
 * PA-305: Self-hosted `live-stt` ASR/TTS provider (`kind: 'live-stt'`).
 *
 * Talks directly to a `live-stt` server:
 * - Discovery: `GET <base>/v1/models` mapping `type: 'asr'` -> `['stt']` and
 *   `type: 'tts'` -> `['tts']` with optional `sample_rate` (`sampleRateHz`).
 * - STT test: `POST <base>/v1/audio/transcriptions` with the embedded test WAV.
 * - TTS test: `POST <base>/v1/audio/speech` requesting raw PCM16 and returning
 *   playable base64 PCM metadata (`audioBase64`, `sampleRateHz`, `audioMimeType`).
 */

import type { DiscoveredPlannerModel, PlannerModelCapability } from '@pocketagent/protocol';
import { pcm16ToWav } from '../voice/live-stt-client.js';
import { getTestUtterancePcm16 } from '../voice/fixtures/test-utterance.js';
import {
  PlannerLlmError,
  type PlannerChatMessage,
  type PlannerLlmProvider,
  type PlannerLlmStreamEvent,
  type PlannerLlmStreamOptions,
  type PlannerLlmTestOptions,
  type PlannerLlmTestResult,
} from './llm-client.js';
import { inferCapabilitiesFromModelId } from './model-capabilities.js';

const LIST_MODELS_TIMEOUT_MS = 10_000;
const AUDIO_TEST_TIMEOUT_MS = 30_000;
const DEFAULT_TTS_TEST_PHRASE = 'This is a test of the speech synthesis service in Pocket Agent.';

export interface LiveSttPlannerProviderOptions {
  baseUrl: string;
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
}

/**
 * Normalizes a `live-stt` base URL so callers can enter either
 * `http://127.0.0.1:8000` or `http://127.0.0.1:8000/v1` without doubling `/v1`.
 */
export function liveSttV1Url(baseUrl: string, suffix: string): string {
  let clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/v1')) {
    clean = clean.slice(0, -'/v1'.length);
  }
  return `${clean}/v1${suffix}`;
}

function summarizeLiveSttError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    if (typeof parsed?.error === 'string' && parsed.error.trim().length > 0) {
      return `live-stt returned ${status}: ${parsed.error.trim().slice(0, 400)}`;
    }
    if (
      parsed?.error &&
      typeof parsed.error === 'object' &&
      typeof (parsed.error as { message?: unknown }).message === 'string'
    ) {
      return `live-stt returned ${status}: ${((parsed.error as { message: string }).message).trim().slice(0, 400)}`;
    }
  } catch {
    // Keep raw text fallback.
  }
  const trimmed = bodyText.trim();
  return trimmed
    ? `live-stt returned ${status}: ${trimmed.slice(0, 400)}`
    : `live-stt returned ${status}`;
}

export class LiveSttPlannerProvider implements PlannerLlmProvider {
  constructor(private readonly opts: LiveSttPlannerProviderOptions) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
      ...extra,
    };
  }

  async listModelsDetailed(): Promise<DiscoveredPlannerModel[]> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const url = liveSttV1Url(this.opts.baseUrl, '/models');

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: this.authHeaders({ accept: 'application/json' }),
        signal: AbortSignal.timeout(LIST_MODELS_TIMEOUT_MS),
      });
    } catch (err) {
      throw new PlannerLlmError(`Could not reach the live-stt endpoint: ${(err as Error).message}`);
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new PlannerLlmError(summarizeLiveSttError(res.status, bodyText), res.status);
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (err) {
      throw new PlannerLlmError(`live-stt /v1/models response was not valid JSON: ${(err as Error).message}`);
    }

    const data = (parsed as { data?: unknown })?.data;
    if (!Array.isArray(data)) {
      throw new PlannerLlmError('live-stt /v1/models response had no "data" array.');
    }

    const out: DiscoveredPlannerModel[] = [];
    for (const rawEntry of data) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const entry = rawEntry as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) continue;

      const rawType = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
      let capabilities: PlannerModelCapability[];
      if (rawType === 'asr' || rawType === 'stt') {
        capabilities = ['stt'];
      } else if (rawType === 'tts') {
        capabilities = ['tts'];
      } else {
        const inferred = inferCapabilitiesFromModelId(id).filter(
          (cap): cap is PlannerModelCapability => cap === 'stt' || cap === 'tts',
        );
        capabilities = inferred.length > 0 ? inferred : ['stt', 'tts'];
      }

      const rawDisplayName =
        typeof entry.display_name === 'string'
          ? entry.display_name.trim()
          : typeof entry.name === 'string'
            ? entry.name.trim()
            : '';

      const rawSampleRate = entry.sample_rate ?? entry.sampleRate;
      const sampleRateHz =
        typeof rawSampleRate === 'number' && Number.isInteger(rawSampleRate) && rawSampleRate > 0
          ? rawSampleRate
          : undefined;

      out.push({
        id,
        ...(rawDisplayName && rawDisplayName !== id ? { displayName: rawDisplayName } : {}),
        capabilities,
        ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
      });
    }

    return out;
  }

  async listModels(): Promise<string[]> {
    const detailed = await this.listModelsDetailed();
    return detailed.map((m) => m.id);
  }

  async *streamComplete(
    _model: string,
    _messages: PlannerChatMessage[],
    _tools?: unknown[],
    _signal?: AbortSignal,
    _options?: PlannerLlmStreamOptions,
  ): AsyncGenerator<PlannerLlmStreamEvent> {
    throw new PlannerLlmError(
      'live-stt providers only support speech-to-text (STT) and text-to-speech (TTS) models, not chat completions.',
    );
    // Satisfy generator signature without yielding.
    yield undefined as never;
  }

  async test(model: string, opts?: PlannerLlmTestOptions): Promise<PlannerLlmTestResult> {
    const startedAt = Date.now();
    const caps: readonly PlannerModelCapability[] =
      opts?.capabilities && opts.capabilities.length > 0
        ? opts.capabilities
        : inferCapabilitiesFromModelId(model);

    if (caps.includes('tts') && !caps.includes('stt')) {
      return this.testTts(model, startedAt, opts?.sampleRateHz);
    }
    if (caps.includes('stt')) {
      return this.testStt(model, startedAt);
    }
    if (caps.includes('tts')) {
      return this.testTts(model, startedAt, opts?.sampleRateHz);
    }
    return {
      ok: false,
      message: 'live-stt models must have the `stt` or `tts` capability to be tested.',
      latencyMs: 0,
    };
  }

  private async testStt(model: string, startedAt: number): Promise<PlannerLlmTestResult> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const url = liveSttV1Url(this.opts.baseUrl, '/audio/transcriptions');
    const wav = pcm16ToWav(getTestUtterancePcm16());
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
    form.append('response_format', 'verbose_json');
    if (model.trim()) {
      form.append('model', model.trim());
    }

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: this.authHeaders(),
        body: form,
        signal: AbortSignal.timeout(AUDIO_TEST_TIMEOUT_MS),
      });
    } catch (err) {
      return {
        ok: false,
        message: `Could not reach live-stt transcription endpoint: ${(err as Error).message}`,
        latencyMs: Date.now() - startedAt,
      };
    }

    const bodyText = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        ok: false,
        message: summarizeLiveSttError(res.status, bodyText),
        latencyMs: Date.now() - startedAt,
      };
    }

    let parsed: unknown;
    try {
      parsed = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      return {
        ok: false,
        message: 'live-stt transcription endpoint returned an unreadable response.',
        latencyMs: Date.now() - startedAt,
      };
    }

    const transcript = (parsed as { text?: unknown })?.text;
    if (typeof transcript !== 'string') {
      return {
        ok: false,
        message: 'live-stt transcription response was missing a transcript.',
        latencyMs: Date.now() - startedAt,
      };
    }

    const trimmed = transcript.trim();
    return {
      ok: true,
      message: trimmed ? `Transcribed: "${trimmed.slice(0, 180)}"` : '(empty transcript)',
      latencyMs: Date.now() - startedAt,
    };
  }

  private async testTts(
    model: string,
    startedAt: number,
    sampleRateHzHint?: number | null,
  ): Promise<PlannerLlmTestResult> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const url = liveSttV1Url(this.opts.baseUrl, '/audio/speech');
    const payload: Record<string, unknown> = {
      input: DEFAULT_TTS_TEST_PHRASE,
      response_format: 'pcm',
    };
    if (model.trim()) {
      payload.model = model.trim();
    }

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: this.authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(AUDIO_TEST_TIMEOUT_MS),
      });
    } catch (err) {
      return {
        ok: false,
        message: `Could not reach live-stt speech endpoint: ${(err as Error).message}`,
        latencyMs: Date.now() - startedAt,
      };
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      return {
        ok: false,
        message: summarizeLiveSttError(res.status, bodyText),
        latencyMs: Date.now() - startedAt,
      };
    }

    const pcm = Buffer.from(await res.arrayBuffer());
    if (pcm.byteLength === 0) {
      return {
        ok: false,
        message: 'live-stt speech endpoint returned empty audio.',
        latencyMs: Date.now() - startedAt,
      };
    }

    const headerRateRaw = res.headers.get('x-sample-rate') ?? res.headers.get('x-audio-sample-rate');
    const headerRate = headerRateRaw ? Number(headerRateRaw) : NaN;
    const sampleRateHz =
      typeof sampleRateHzHint === 'number' && Number.isInteger(sampleRateHzHint) && sampleRateHzHint > 0
        ? sampleRateHzHint
        : Number.isInteger(headerRate) && headerRate > 0
          ? headerRate
          : model.toLowerCase().includes('piper')
            ? 22050
            : 24000;

    const durationSec = pcm.byteLength / (sampleRateHz * 2);
    const kb = Math.max(1, Math.round(pcm.byteLength / 1024));
    return {
      ok: true,
      message: `Synthesized test speech (${durationSec.toFixed(1)}s, ${sampleRateHz} Hz PCM, ${kb} KB).`,
      latencyMs: Date.now() - startedAt,
      audioBase64: pcm.toString('base64'),
      sampleRateHz,
      audioMimeType: 'audio/pcm',
    };
  }
}
