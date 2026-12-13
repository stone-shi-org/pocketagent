import type Database from 'better-sqlite3';
import {
  GEMINI_PROVIDER_DEFAULTS,
  MAX_STICKER_RASTER_BYTES,
  MAX_STICKER_RASTER_DIM_PX,
  OPENCODE_GO_PROVIDER_DEFAULTS,
  STICKER_OCCASIONS,
  plannerModelHasCapability,
  type GenerateStickerRequest,
  type GenerateStickerResponse,
  type StickerGenerateStatusResponse,
  type StickerOccasion,
  type StickerStylePreset,
} from '@pocketagent/protocol';
import {
  decodePngToRgba,
  downscaleRgba,
  encodeRgbaToPng,
} from '../notes/ink-rasterizer.js';
import { geminiV1BetaUrl, stripGeminiModelPrefix } from '../planner/gemini-api.js';
import {
  decryptPlannerProviderSecret,
  readPlannerModelById,
  readPlannerProvider,
  readPlannerSettings,
  type PlannerModelRow,
  type PlannerProviderRow,
} from '../planner/store.js';
import { ClipartError, type ClipartService, type StickerAutoTagger } from './index.js';
import { inferStickerMetadataFromKeywords, type FetchLike } from './remote-sources.js';

/**
 * PA-299 (Epic PA-295, Ink Notebooks 4): AI sticker generation using a
 * separately configured `image`-capable model (`stickerImageModelId`), with
 * optional pure-TypeScript transparent background removal and full PA-297
 * metadata enrichment (`occasions`, `category`, `tags`, `ai-generated`, `aiPrompt`).
 */

const IMAGE_GEN_TIMEOUT_MS = 60_000;
const VALID_OCCASION_SET = new Set<string>(STICKER_OCCASIONS);

export const STICKER_STYLE_PROMPT_FRAGMENTS: Readonly<Record<StickerStylePreset, string>> = {
  'flat-sticker':
    'flat vector-style die-cut planner sticker with crisp clean edges, vibrant colors, subtle white sticker border, no text',
  'line-icon':
    'minimalist clean monoline vector icon sticker with crisp uniform strokes, simple iconic silhouette, no text',
  watercolor:
    'delicate hand-painted watercolor planner sticker illustration with soft translucent washes and clean outer contour, no text',
  emoji:
    'cute glossy expressive emoji-like icon sticker with friendly bold shapes and bright shading, no text',
};

export function buildStickerGenerationPrompt(
  userPrompt: string,
  style: StickerStylePreset,
): string {
  const clean = userPrompt.trim().replace(/\s+/g, ' ');
  const styleFrag = STICKER_STYLE_PROMPT_FRAGMENTS[style] ?? STICKER_STYLE_PROMPT_FRAGMENTS['flat-sticker'];
  return (
    `Create a single centered ${styleFrag} depicting: ${clean}. ` +
    'Isolated on a plain transparent or solid pure-white background, no frame, no watermark, no extra text, suitable as a small planner sticker.'
  );
}

function summarizeStickerNameFromPrompt(prompt: string): string {
  const cleaned = prompt
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'AI Sticker';
  const words = cleaned.split(' ').slice(0, 5);
  return words
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : ''))
    .join(' ')
    .slice(0, 80);
}

// ---------------------------------------------------------------------------
// Pure-TypeScript PNG background removal & resizing

export interface BackgroundRemovalResult {
  png: Buffer;
  width: number;
  height: number;
  removed: boolean;
}

function colorDistanceSq(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return dr * dr + dg * dg + db * db;
}

/**
 * Removes a uniform edge-connected background from a PNG raster sticker using
 * corner color sampling + BFS flood fill with anti-aliased edge feathering, and
 * ensures dimensions stay within `MAX_STICKER_RASTER_DIM_PX` (512 px).
 *
 * If the PNG already has border transparency (> 5% of perimeter pixels with
 * alpha < 200), existing alpha is preserved untouched.
 */
export function processGeneratedPngSticker(
  pngBytes: Buffer,
  opts: { removeBackground?: boolean; tolerance?: number; maxDimPx?: number } = {},
): BackgroundRemovalResult {
  const decoded = decodePngToRgba(pngBytes);
  if (!decoded) {
    return { png: pngBytes, width: 0, height: 0, removed: false };
  }

  const maxDim = opts.maxDimPx ?? MAX_STICKER_RASTER_DIM_PX;
  let { rgba, width, height } = decoded;
  if (width > maxDim || height > maxDim) {
    const scale = maxDim / Math.max(width, height);
    const dstW = Math.max(1, Math.round(width * scale));
    const dstH = Math.max(1, Math.round(height * scale));
    rgba = downscaleRgba(rgba, width, height, dstW, dstH);
    width = dstW;
    height = dstH;
  } else {
    rgba = new Uint8Array(rgba);
  }

  if (!opts.removeBackground) {
    return {
      png: encodeRgbaToPng(rgba, width, height),
      width,
      height,
      removed: false,
    };
  }

  // Check whether border already has transparency (e.g. provider honored transparent background).
  let borderCount = 0;
  let transparentBorderCount = 0;
  for (let x = 0; x < width; x++) {
    borderCount += 2;
    if (rgba[(x * 4) + 3]! < 200) transparentBorderCount += 1;
    if (rgba[((height - 1) * width + x) * 4 + 3]! < 200) transparentBorderCount += 1;
  }
  for (let y = 1; y < height - 1; y++) {
    borderCount += 2;
    if (rgba[(y * width) * 4 + 3]! < 200) transparentBorderCount += 1;
    if (rgba[(y * width + (width - 1)) * 4 + 3]! < 200) transparentBorderCount += 1;
  }
  if (borderCount > 0 && transparentBorderCount / borderCount > 0.05) {
    return {
      png: encodeRgbaToPng(rgba, width, height),
      width,
      height,
      removed: false,
    };
  }

  // Sample the 4 corners and pick the color that best matches the majority of corners.
  const corners = [
    0,
    width - 1,
    (height - 1) * width,
    (height - 1) * width + (width - 1),
  ].map((idx) => ({
    r: rgba[idx * 4]!,
    g: rgba[idx * 4 + 1]!,
    b: rgba[idx * 4 + 2]!,
  }));

  let bgR = corners[0]!.r;
  let bgG = corners[0]!.g;
  let bgB = corners[0]!.b;
  let bestAgree = -1;
  for (const c of corners) {
    let agree = 0;
    for (const o of corners) {
      if (colorDistanceSq(c.r, c.g, c.b, o.r, o.g, o.b) <= 32 * 32) agree += 1;
    }
    if (agree > bestAgree) {
      bestAgree = agree;
      bgR = c.r;
      bgG = c.g;
      bgB = c.b;
    }
  }

  const tol = Math.max(8, Math.min(90, opts.tolerance ?? 36));
  const tolSq = tol * tol;
  const featherTol = tol + 20;
  const featherTolSq = featherTol * featherTol;

  const totalPx = width * height;
  const visited = new Uint8Array(totalPx);
  const queue = new Int32Array(totalPx);
  let head = 0;
  let tail = 0;

  const enqueueIfBg = (x: number, y: number) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    const off = idx * 4;
    const distSq = colorDistanceSq(rgba[off]!, rgba[off + 1]!, rgba[off + 2]!, bgR, bgG, bgB);
    if (distSq <= tolSq) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueueIfBg(x, 0);
    enqueueIfBg(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueueIfBg(0, y);
    enqueueIfBg(width - 1, y);
  }

  let clearedCount = 0;
  while (head < tail) {
    const idx = queue[head++]!;
    rgba[idx * 4 + 3] = 0;
    clearedCount += 1;

    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueueIfBg(x - 1, y);
    if (x + 1 < width) enqueueIfBg(x + 1, y);
    if (y > 0) enqueueIfBg(x, y - 1);
    if (y + 1 < height) enqueueIfBg(x, y + 1);
  }

  // Soft 1-pixel anti-alias feathering on neighbors immediately touching cleared background.
  if (clearedCount > 0) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (visited[idx]) continue;
        const touchesBg =
          (x > 0 && visited[idx - 1] === 1) ||
          (x + 1 < width && visited[idx + 1] === 1) ||
          (y > 0 && visited[idx - width] === 1) ||
          (y + 1 < height && visited[idx + width] === 1);
        if (!touchesBg) continue;
        const off = idx * 4;
        const distSq = colorDistanceSq(rgba[off]!, rgba[off + 1]!, rgba[off + 2]!, bgR, bgG, bgB);
        if (distSq <= featherTolSq) {
          const dist = Math.sqrt(distSq);
          const ratio = Math.max(0, Math.min(1, (dist - tol) / (featherTol - tol)));
          rgba[off + 3] = Math.round(rgba[off + 3]! * ratio);
        }
      }
    }
  }

  return {
    png: encodeRgbaToPng(rgba, width, height),
    width,
    height,
    removed: clearedCount > 0,
  };
}

// ---------------------------------------------------------------------------
// Configured Sticker Image Model resolution & invocation

export interface StickerImageModelDescriptor {
  configured: boolean;
  modelRowId: string | null;
  modelId: string | null;
  modelLabel: string | null;
  providerId: string | null;
  providerKind: PlannerProviderRow['kind'] | null;
  providerLabel: string | null;
  providerBaseUrl: string | null;
  costDisclosure: string;
}

function effectiveProviderBaseUrl(provider: PlannerProviderRow): string {
  if (provider.baseUrl.trim()) return provider.baseUrl.trim();
  if (provider.kind === 'gemini') return GEMINI_PROVIDER_DEFAULTS.baseUrl;
  if (provider.kind === 'opencode-go') return OPENCODE_GO_PROVIDER_DEFAULTS.baseUrl;
  return '';
}

function normalizeOpenAiImagesUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/images/generations')) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/images/generations`;
  return `${clean}/v1/images/generations`;
}

export interface ClipartGenerateServiceOptions {
  db: Database.Database;
  clipart: ClipartService;
  settingsEncKey?: Buffer;
  fetchImpl?: FetchLike;
}

export class ClipartGenerateService {
  private readonly db: Database.Database;
  private readonly clipart: ClipartService;
  private readonly settingsEncKey?: Buffer;
  private readonly fetchImpl?: FetchLike;

  constructor(opts: ClipartGenerateServiceOptions) {
    this.db = opts.db;
    this.clipart = opts.clipart;
    this.settingsEncKey = opts.settingsEncKey;
    this.fetchImpl = opts.fetchImpl;
  }

  describeConfiguredModel(): StickerImageModelDescriptor {
    const settings = readPlannerSettings(this.db);
    const ref = settings.stickerImageModelId;
    if (!ref) {
      return {
        configured: false,
        modelRowId: null,
        modelId: null,
        modelLabel: null,
        providerId: null,
        providerKind: null,
        providerLabel: null,
        providerBaseUrl: null,
        costDisclosure:
          'No Sticker image model configured. Pick a model with the `image` capability in Settings → Providers and Models.',
      };
    }

    const modelRow: PlannerModelRow | null = readPlannerModelById(this.db, ref);
    if (!modelRow || !plannerModelHasCapability(modelRow, 'image')) {
      return {
        configured: false,
        modelRowId: ref,
        modelId: modelRow?.modelId ?? null,
        modelLabel: modelRow?.label ?? null,
        providerId: modelRow?.providerId ?? null,
        providerKind: null,
        providerLabel: null,
        providerBaseUrl: null,
        costDisclosure:
          'The selected Sticker image model is unavailable or lacks the `image` capability. Pick an image-capable model in Settings → Providers and Models.',
      };
    }

    const provider = readPlannerProvider(this.db, modelRow.providerId);
    if (!provider) {
      return {
        configured: false,
        modelRowId: modelRow.id,
        modelId: modelRow.modelId,
        modelLabel: modelRow.label,
        providerId: modelRow.providerId,
        providerKind: null,
        providerLabel: null,
        providerBaseUrl: null,
        costDisclosure:
          'Provider for the configured Sticker image model was not found. Pick another model in Settings.',
      };
    }

    const baseUrl = effectiveProviderBaseUrl(provider);
    const target = baseUrl ? `${provider.label} (${baseUrl})` : provider.label;
    return {
      configured: true,
      modelRowId: modelRow.id,
      modelId: modelRow.modelId,
      modelLabel: modelRow.label,
      providerId: provider.id,
      providerKind: provider.kind,
      providerLabel: provider.label,
      providerBaseUrl: baseUrl || null,
      costDisclosure: `Generating a sticker sends your prompt to ${target} using ${modelRow.label} and incurs per-image provider API charges.`,
    };
  }

  getStatus(): StickerGenerateStatusResponse {
    const desc = this.describeConfiguredModel();
    return {
      configured: desc.configured,
      modelId: desc.modelRowId,
      modelLabel: desc.modelLabel,
      providerLabel: desc.providerLabel,
      providerBaseUrl: desc.providerBaseUrl,
      costDisclosure: desc.costDisclosure,
    };
  }

  private async invokeImageModel(
    provider: PlannerProviderRow,
    modelRow: PlannerModelRow,
    fullPrompt: string,
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    const fetchFn = this.fetchImpl ?? fetch;
    const secret = decryptPlannerProviderSecret(provider, this.settingsEncKey);
    if (secret.error) {
      throw new ClipartError(secret.error, 'not_configured', 400);
    }

    if (provider.kind === 'gemini') {
      const apiKey = secret.apiKey;
      if (!apiKey) {
        throw new ClipartError(
          `Provider "${provider.label}" has no API key configured.`,
          'not_configured',
          400,
        );
      }
      const bareModel = stripGeminiModelPrefix(modelRow.modelId);
      const isImagen = /\bimagen/i.test(bareModel) || bareModel.toLowerCase().includes('imagen');

      if (isImagen) {
        const url = geminiV1BetaUrl(
          effectiveProviderBaseUrl(provider),
          `/models/${encodeURIComponent(bareModel)}:predict`,
        );
        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            instances: [{ prompt: fullPrompt }],
            parameters: { sampleCount: 1, outputOptions: { mimeType: 'image/png' } },
          }),
          signal: AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new ClipartError(
            `Image generation failed (HTTP ${res.status}): ${text.slice(0, 240)}`,
            'bad_request',
            502,
          );
        }
        const json = (await res.json()) as {
          predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
        };
        const pred = json.predictions?.[0];
        if (!pred?.bytesBase64Encoded) {
          throw new ClipartError('Gemini Imagen returned no image data.', 'bad_request', 502);
        }
        return {
          bytes: Buffer.from(pred.bytesBase64Encoded, 'base64'),
          mimeType: pred.mimeType || 'image/png',
        };
      }

      // Gemini multimodal image generation (`gemini-2.5-flash-image`, etc.)
      const url = geminiV1BetaUrl(
        effectiveProviderBaseUrl(provider),
        `/models/${encodeURIComponent(bareModel)}:generateContent`,
      );
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
        signal: AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new ClipartError(
          `Gemini image generation failed (HTTP ${res.status}): ${text.slice(0, 240)}`,
          'bad_request',
          502,
        );
      }
      const json = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> };
        }>;
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const imgPart = parts.find((p) => p.inlineData?.data);
      if (!imgPart?.inlineData?.data) {
        throw new ClipartError('Gemini image model returned no inline image part.', 'bad_request', 502);
      }
      return {
        bytes: Buffer.from(imgPart.inlineData.data, 'base64'),
        mimeType: imgPart.inlineData.mimeType || 'image/png',
      };
    }

    if (
      provider.kind === 'claude-oauth' ||
      provider.kind === 'codex-oauth' ||
      provider.kind === 'antigravity-oauth'
    ) {
      throw new ClipartError(
        `Provider "${provider.label}" (${provider.kind}) does not expose an image generation API. Pick an OpenAI-compatible or Gemini image model in Settings.`,
        'not_configured',
        400,
      );
    }

    // OpenAI-compatible `/v1/images/generations`
    const baseUrl = effectiveProviderBaseUrl(provider);
    if (!baseUrl) {
      throw new ClipartError(`Provider "${provider.label}" has no base URL configured.`, 'not_configured', 400);
    }
    const url = normalizeOpenAiImagesUrl(baseUrl);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (secret.apiKey) {
      headers.authorization = `Bearer ${secret.apiKey}`;
    }

    const callOpenAi = async (bodyObj: Record<string, unknown>) =>
      fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS),
      });

    let res = await callOpenAi({
      model: modelRow.modelId,
      prompt: fullPrompt,
      n: 1,
      size: '1024x1024',
      response_format: 'b64_json',
      background: 'transparent',
    });

    // Some OpenAI-compatible gateways reject unknown keys like `background` or `response_format`.
    if (res.status === 400 || res.status === 422) {
      res = await callOpenAi({
        model: modelRow.modelId,
        prompt: fullPrompt,
        n: 1,
        size: '1024x1024',
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ClipartError(
        `Image generation failed (HTTP ${res.status}): ${text.slice(0, 240)}`,
        'bad_request',
        502,
      );
    }

    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string; b64?: string; url?: string }>;
    };
    const item = json.data?.[0];
    const b64 = item?.b64_json || item?.b64;
    if (b64) {
      const cleanB64 = b64.replace(/^data:image\/[a-z+.-]+;base64,/i, '');
      return { bytes: Buffer.from(cleanB64, 'base64'), mimeType: 'image/png' };
    }

    // Only fetch a returned URL if it stays strictly on the provider's own origin (never SSRF).
    if (item?.url) {
      let targetUrl: URL;
      let providerUrl: URL;
      try {
        targetUrl = new URL(item.url);
        providerUrl = new URL(url);
      } catch {
        throw new ClipartError('Image provider returned a malformed image URL.', 'bad_request', 502);
      }
      if (targetUrl.origin !== providerUrl.origin) {
        throw new ClipartError(
          'Image provider returned a cross-origin URL instead of base64 image data (refused for security).',
          'bad_request',
          502,
        );
      }
      const imgRes = await fetchFn(targetUrl.toString(), {
        redirect: 'error',
        signal: AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS),
      });
      if (!imgRes.ok) {
        throw new ClipartError(`Failed to fetch generated image (HTTP ${imgRes.status}).`, 'bad_request', 502);
      }
      const buf = Buffer.from(await imgRes.arrayBuffer());
      if (buf.byteLength > MAX_STICKER_RASTER_BYTES) {
        throw new ClipartError('Generated image exceeds maximum allowed size.', 'too_large', 413);
      }
      return { bytes: buf, mimeType: imgRes.headers.get('content-type') || 'image/png' };
    }

    throw new ClipartError('Image model returned neither base64 image data nor a valid image URL.', 'bad_request', 502);
  }

  async generateSticker(
    req: GenerateStickerRequest,
    opts?: { autoTagger?: StickerAutoTagger | null },
  ): Promise<GenerateStickerResponse> {
    const desc = this.describeConfiguredModel();
    if (!desc.configured || !desc.modelRowId || !desc.providerId || !desc.modelLabel || !desc.providerLabel) {
      throw new ClipartError(desc.costDisclosure, 'not_configured', 503);
    }
    const modelRow = readPlannerModelById(this.db, desc.modelRowId);
    const provider = readPlannerProvider(this.db, desc.providerId);
    if (!modelRow || !provider) {
      throw new ClipartError('Configured Sticker image model is no longer available.', 'not_configured', 503);
    }

    const style: StickerStylePreset = req.style ?? 'flat-sticker';
    const fullPrompt = buildStickerGenerationPrompt(req.prompt, style);
    const rawImage = await this.invokeImageModel(provider, modelRow, fullPrompt);

    if (rawImage.bytes.byteLength === 0 || rawImage.bytes.byteLength > MAX_STICKER_RASTER_BYTES) {
      throw new ClipartError(
        `Generated image size (${rawImage.bytes.byteLength} bytes) is invalid or exceeds limit.`,
        rawImage.bytes.byteLength > MAX_STICKER_RASTER_BYTES ? 'too_large' : 'bad_request',
        rawImage.bytes.byteLength > MAX_STICKER_RASTER_BYTES ? 413 : 502,
      );
    }

    const isWebp = rawImage.mimeType.toLowerCase().includes('webp');
    let finalBytes = rawImage.bytes;
    let backgroundRemoved = false;
    let ext: 'png' | 'webp' = isWebp ? 'webp' : 'png';

    if (!isWebp) {
      const processed = processGeneratedPngSticker(rawImage.bytes, {
        removeBackground: req.removeBackground !== false,
        maxDimPx: MAX_STICKER_RASTER_DIM_PX,
      });
      finalBytes = processed.png;
      backgroundRemoved = processed.removed;
      ext = 'png';
    }

    const explicitOccasions = (req.occasions ?? []).filter((o): o is StickerOccasion =>
      VALID_OCCASION_SET.has(o),
    );
    const inferred = inferStickerMetadataFromKeywords({
      name: req.prompt,
      tags: ['ai-generated', style],
      explicitOccasions,
    });
    const displayName = summarizeStickerNameFromPrompt(req.prompt);
    const tags = [...new Set(['ai-generated', style, ...inferred.tags])].slice(0, 30);

    const ingested = await this.clipart.ingestSticker({
      fileName: `${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'ai-sticker'}.${ext}`,
      bytes: finalBytes,
      name: displayName,
      description: `AI-generated ${style} sticker: ${req.prompt.trim().slice(0, 220)}`,
      tags,
      occasions: inferred.occasions,
      category: inferred.category,
      style,
      pack: 'ai-generated',
      defaultSize: 'small',
      source: 'ai-generated',
      license: 'AI Generated',
      attribution: `Generated by ${desc.modelLabel} (${desc.providerLabel})`,
      aiPrompt: req.prompt.trim(),
      aiModel: `${desc.modelLabel} (${desc.providerLabel})`,
      autoTagger: opts?.autoTagger ?? null,
      mergeAutoTag: true,
    });

    return {
      ok: true,
      sticker: ingested.sticker,
      modelLabel: desc.modelLabel,
      providerLabel: desc.providerLabel,
      backgroundRemoved,
      ...(ingested.autoTagModel ? { autoTagModel: ingested.autoTagModel } : {}),
    };
  }
}
