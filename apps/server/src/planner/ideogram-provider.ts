/**
 * Native Ideogram REST API provider (`kind: 'ideogram'`).
 *
 * Authenticates via the `Api-Key` header (never Bearer) against
 * `https://api.ideogram.ai` (or an operator-configured base URL):
 * - V2 models (default, e.g. `ideogram-4-6`, `ideogram-4-5`):
 *   - Generate: `POST <base>/v2/image/generate/<model>` (JSON)
 *   - Precise Edit: `POST <base>/v2/image/precise-edit/<model>` (multipart/form-data)
 * - V3 models (`ideogram-v3*`):
 *   - Generate: `POST <base>/v1/ideogram-v3/generate` (multipart/form-data)
 *   - Edit: `POST <base>/v1/ideogram-v3/edit` (multipart/form-data)
 */

import {
  IDEOGRAM_PROVIDER_DEFAULTS,
  type DiscoveredPlannerModel,
} from '@pocketagent/protocol';
import {
  PlannerLlmError,
  type PlannerChatMessage,
  type PlannerLlmProvider,
  type PlannerLlmStreamEvent,
  type PlannerLlmStreamOptions,
  type PlannerLlmTestOptions,
  type PlannerLlmTestResult,
} from './llm-client.js';

const IDEOGRAM_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface IdeogramPlannerProviderOptions {
  baseUrl?: string;
  apiKey: string | null;
  fetchImpl?: typeof fetch;
}

export interface IdeogramImageResult {
  bytes: Buffer;
  mimeType: string;
}

export interface IdeogramEditImageInput {
  baseUrl?: string;
  apiKey: string;
  model: string;
  prompt: string;
  imageBytes: Buffer;
  imageMimeType: string;
  imageFileName: string;
  maskBytes?: Buffer;
  maskMimeType?: string;
  maskFileName?: string;
  referenceImages?: ReadonlyArray<{
    bytes: Buffer;
    mimeType: string;
    fileName: string;
  }>;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface IdeogramGenerateImageInput {
  baseUrl?: string;
  apiKey: string;
  model: string;
  prompt: string;
  aspectRatio?: string;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

function ideogramRequestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(IDEOGRAM_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function normalizeIdeogramBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl ?? '').trim() || IDEOGRAM_PROVIDER_DEFAULTS.baseUrl;
  return raw.replace(/\/+$/, '').replace(/\/v[12]$/i, '');
}

function isIdeogramV3Model(model: string): boolean {
  return /^ideogram-?v?3(?:$|[-_.])/i.test(model.trim());
}

/**
 * Ideogram returns temporary signed HTTPS URLs on Google Cloud Storage or
 * `*.ideogram.ai` (or the provider's own origin in tests/proxies). Restrict
 * downloads to that closed allowlist with `redirect: 'error'` to prevent SSRF.
 */
function isAllowedIdeogramImageUrl(target: URL, providerOrigin: string): boolean {
  if (target.origin === providerOrigin) return true;
  if (target.protocol !== 'https:') return false;
  const host = target.hostname.toLowerCase();
  return (
    host === 'storage.googleapis.com' ||
    host === 'ideogram.ai' ||
    host.endsWith('.ideogram.ai')
  );
}

function summarizeIdeogramError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: unknown;
      message?: unknown;
      detail?: unknown;
    };
    const candidates: unknown[] = [
      parsed.message,
      parsed.detail,
      parsed.error,
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as { message?: unknown }).message
        : null,
    ];
    const msg = candidates.find((c): c is string => typeof c === 'string' && c.trim().length > 0)?.trim() ?? '';
    if (msg) return `Ideogram API error (${status}): ${msg.slice(0, 320)}`;
  } catch {
    // Keep plain text fallback.
  }
  const trimmed = bodyText.trim().slice(0, 240);
  return trimmed ? `Ideogram API error (${status}): ${trimmed}` : `Ideogram API error (HTTP ${status}).`;
}

async function parseIdeogramImageResponse(
  res: Response,
  providerBaseUrl: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<IdeogramImageResult> {
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new PlannerLlmError(summarizeIdeogramError(res.status, text), res.status);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('image/')) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) {
      throw new PlannerLlmError('Ideogram returned an empty image body.');
    }
    if (buf.byteLength > maxBytes) {
      throw new PlannerLlmError('Ideogram returned an image exceeding the maximum allowed size.');
    }
    return { bytes: buf, mimeType: contentType.split(';')[0]!.trim() || 'image/png' };
  }

  let parsed: {
    data?: Array<{ url?: string; b64_json?: string; b64?: string; image?: string }>;
    url?: string;
    b64_json?: string;
  };
  try {
    parsed = (await res.json()) as typeof parsed;
  } catch (err) {
    throw new PlannerLlmError(`Ideogram API response was not valid JSON: ${(err as Error).message}`);
  }

  const first = parsed.data?.[0];
  const b64 = first?.b64_json || first?.b64 || parsed.b64_json;
  if (b64) {
    const clean = b64.replace(/^data:image\/[a-z+.-]+;base64,/i, '');
    const bytes = Buffer.from(clean, 'base64');
    if (bytes.byteLength > maxBytes) {
      throw new PlannerLlmError('Ideogram returned an image exceeding the maximum allowed size.');
    }
    return { bytes, mimeType: 'image/png' };
  }

  const rawUrl = first?.url || parsed.url;
  if (!rawUrl) {
    throw new PlannerLlmError('Ideogram API returned neither image data nor an image URL.');
  }

  let targetUrl: URL;
  let providerUrl: URL;
  try {
    targetUrl = new URL(rawUrl);
    providerUrl = new URL(providerBaseUrl);
  } catch {
    throw new PlannerLlmError('Ideogram API returned a malformed image URL.');
  }

  if (!isAllowedIdeogramImageUrl(targetUrl, providerUrl.origin)) {
    throw new PlannerLlmError(
      `Ideogram API returned a disallowed image host (${targetUrl.hostname}); refused for security.`,
    );
  }

  let imgRes: Response;
  try {
    imgRes = await fetchImpl(targetUrl.toString(), {
      redirect: 'error',
      signal: ideogramRequestSignal(signal),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new PlannerLlmError(`Failed to download Ideogram image: ${(err as Error).message}`);
  }
  if (!imgRes.ok) {
    throw new PlannerLlmError(`Failed to download Ideogram image (HTTP ${imgRes.status}).`, imgRes.status);
  }
  const buf = Buffer.from(await imgRes.arrayBuffer());
  if (buf.byteLength === 0) {
    throw new PlannerLlmError('Downloaded Ideogram image was empty.');
  }
  if (buf.byteLength > maxBytes) {
    throw new PlannerLlmError('Downloaded Ideogram image exceeds maximum allowed size.');
  }
  const imgMime = (imgRes.headers.get('content-type') || 'image/png').split(';')[0]!.trim();
  return { bytes: buf, mimeType: imgMime || 'image/png' };
}

export async function ideogramGenerateImage(
  input: IdeogramGenerateImageInput,
): Promise<IdeogramImageResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const base = normalizeIdeogramBaseUrl(input.baseUrl);
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const model = input.model.trim() || IDEOGRAM_PROVIDER_DEFAULTS.defaultModels[0];

  if (!input.apiKey.trim()) {
    throw new PlannerLlmError('Ideogram provider has no API key configured.');
  }

  let res: Response;
  if (isIdeogramV3Model(model)) {
    const url = `${base}/v1/ideogram-v3/generate`;
    const form = new FormData();
    form.append('prompt', input.prompt);
    form.append('num_images', '1');
    if (input.aspectRatio) {
      form.append('aspect_ratio', input.aspectRatio.replace(':', 'x'));
    }
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Api-Key': input.apiKey },
        body: form,
        signal: ideogramRequestSignal(input.signal),
      });
    } catch (err) {
      if (input.signal?.aborted) throw err;
      throw new PlannerLlmError(`Could not reach Ideogram API: ${(err as Error).message}`);
    }
  } else {
    const url = `${base}/v2/image/generate/${encodeURIComponent(model)}`;
    const body: Record<string, unknown> = {
      prompt: input.prompt,
      num_images: 1,
      ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
    };
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Api-Key': input.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: ideogramRequestSignal(input.signal),
      });
    } catch (err) {
      if (input.signal?.aborted) throw err;
      throw new PlannerLlmError(`Could not reach Ideogram API: ${(err as Error).message}`);
    }
  }

  return parseIdeogramImageResponse(res, base, maxBytes, fetchImpl, input.signal);
}

export async function ideogramEditImage(
  input: IdeogramEditImageInput,
): Promise<IdeogramImageResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const base = normalizeIdeogramBaseUrl(input.baseUrl);
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const model = input.model.trim() || IDEOGRAM_PROVIDER_DEFAULTS.defaultModels[0];

  if (!input.apiKey.trim()) {
    throw new PlannerLlmError('Ideogram provider has no API key configured.');
  }

  const form = new FormData();
  form.append(
    'image',
    new Blob([new Uint8Array(input.imageBytes)], { type: input.imageMimeType }),
    input.imageFileName,
  );
  form.append('prompt', input.prompt);

  if (input.maskBytes && input.maskBytes.byteLength > 0) {
    form.append(
      'mask',
      new Blob([new Uint8Array(input.maskBytes)], { type: input.maskMimeType || 'image/png' }),
      input.maskFileName || 'mask.png',
    );
  }

  let url: string;
  if (isIdeogramV3Model(model)) {
    url = `${base}/v1/ideogram-v3/edit`;
    for (const ref of (input.referenceImages ?? []).slice(0, 4)) {
      form.append(
        'style_reference_images',
        new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType }),
        ref.fileName,
      );
    }
  } else {
    url = `${base}/v2/image/precise-edit/${encodeURIComponent(model)}`;
    form.append('context_window', 'auto');
    for (const ref of (input.referenceImages ?? []).slice(0, 4)) {
      form.append(
        'reference_images',
        new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType }),
        ref.fileName,
      );
    }
  }

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Api-Key': input.apiKey },
      body: form,
      signal: ideogramRequestSignal(input.signal),
    });
  } catch (err) {
    if (input.signal?.aborted) throw err;
    throw new PlannerLlmError(`Could not reach Ideogram API: ${(err as Error).message}`);
  }

  return parseIdeogramImageResponse(res, base, maxBytes, fetchImpl, input.signal);
}

export class IdeogramPlannerProvider implements PlannerLlmProvider {
  constructor(private readonly opts: IdeogramPlannerProviderOptions) {}

  async listModelsDetailed(): Promise<DiscoveredPlannerModel[]> {
    return IDEOGRAM_PROVIDER_DEFAULTS.models.map((m) => ({
      id: m.id,
      displayName: m.label,
      capabilities: [...m.capabilities],
    }));
  }

  async listModels(): Promise<string[]> {
    return [...IDEOGRAM_PROVIDER_DEFAULTS.defaultModels];
  }

  // eslint-disable-next-line require-yield
  async *streamComplete(
    _model: string,
    _messages: PlannerChatMessage[],
    _tools?: unknown[],
    _signal?: AbortSignal,
    _options?: PlannerLlmStreamOptions,
  ): AsyncGenerator<PlannerLlmStreamEvent> {
    throw new PlannerLlmError(
      'Ideogram providers only support image generation and editing, not chat completions.',
    );
  }

  async test(model: string, _opts?: PlannerLlmTestOptions): Promise<PlannerLlmTestResult> {
    const startedAt = Date.now();
    if (!this.opts.apiKey?.trim()) {
      return {
        ok: false,
        message: 'Ideogram provider has no API key configured.',
        latencyMs: 0,
      };
    }
    try {
      const { bytes, mimeType } = await ideogramGenerateImage({
        baseUrl: this.opts.baseUrl,
        apiKey: this.opts.apiKey,
        model,
        prompt: 'A small solid blue circle on a plain white background.',
        aspectRatio: '1:1',
        fetchImpl: this.opts.fetchImpl,
      });
      const kb = Math.max(1, Math.round(bytes.byteLength / 1024));
      return {
        ok: true,
        message: `Generated test image (${mimeType}, ${kb} KB).`,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      const message = err instanceof PlannerLlmError ? err.message : (err as Error).message;
      return { ok: false, message, latencyMs: Date.now() - startedAt };
    }
  }
}
