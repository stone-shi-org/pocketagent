import type Database from 'better-sqlite3';
import {
  GEMINI_PROVIDER_DEFAULTS,
  IDEOGRAM_PROVIDER_DEFAULTS,
  MAX_STICKER_RASTER_BYTES,
  MAX_STICKER_RASTER_DIM_PX,
  OPENAI_PROVIDER_DEFAULTS,
  OPENCODE_GO_PROVIDER_DEFAULTS,
  STICKER_OCCASIONS,
  plannerModelHasCapability,
  type GenerateStickerRequest,
  type GenerateStickerResponse,
  type StickerGenerateStatusResponse,
  type StickerGenerationMode,
  type StickerOccasion,
  type StickerStylePreset,
} from '@pocketagent/protocol';
import {
  decodePngToRgba,
  downscaleRgba,
  encodeRgbaToPng,
} from '../notes/ink-rasterizer.js';
import type { PlannerChatService } from '../planner/chats.js';
import { geminiV1BetaUrl, stripGeminiModelPrefix } from '../planner/gemini-api.js';
import { ideogramEditImage, ideogramGenerateImage } from '../planner/ideogram-provider.js';
import type { PlannerChatMessage } from '../planner/llm-client.js';
import {
  decryptPlannerProviderSecret,
  readPlannerModelById,
  readPlannerProvider,
  readPlannerSettings,
  resolvePlannerModel,
  type PlannerModelRow,
  type PlannerProviderRow,
} from '../planner/store.js';
import { ClipartError, type ClipartService, type StickerAutoTagger } from './index.js';
import { inferStickerMetadataFromKeywords, type FetchLike } from './remote-sources.js';

/**
 * PA-299 (Epic PA-295, Ink Notebooks 4): AI sticker generation supporting both:
 * 1. Raster PNG/WebP generation via a configured `image`-capable model
 *    (`stickerImageModelId`) with optional transparent background removal, and
 * 2. Vector SVG generation via any configured chat model (Claude, Codex, Gemini,
 *    OpenAI-compatible, etc.) sanitized through `sanitizeSvg` on ingest.
 */

// 3 minutes so self-hosted GPU proxies (e.g. unloading a local LLM and
// cold-loading diffusion weights on sd-server) do not time out mid-render.
const IMAGE_GEN_TIMEOUT_MS = 180_000;
const SVG_GEN_TIMEOUT_MS = 45_000;

function imageRequestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
export const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024;
export const GENERATED_IMAGE_ASPECT_RATIOS = ['1:1', '16:9', '4:3', '3:4', '9:16'] as const;
export type GeneratedImageAspectRatio = (typeof GENERATED_IMAGE_ASPECT_RATIOS)[number];
const VALID_OCCASION_SET = new Set<string>(STICKER_OCCASIONS);

export function detectRasterImageFormat(
  bytes: Buffer,
  fallbackMimeType?: string,
): { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; ext: 'png' | 'jpg' | 'webp' } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  const lower = (fallbackMimeType ?? '').toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (lower.includes('webp')) return { mimeType: 'image/webp', ext: 'webp' };
  return { mimeType: 'image/png', ext: 'png' };
}

function openAiSizeForAspectRatio(aspectRatio: GeneratedImageAspectRatio | undefined): string {
  switch (aspectRatio) {
    case '16:9':
    case '4:3':
      return '1536x1024';
    case '9:16':
    case '3:4':
      return '1024x1536';
    default:
      return '1024x1024';
  }
}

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

export const SVG_STYLE_GUIDANCE: Readonly<Record<StickerStylePreset, string>> = {
  'flat-sticker':
    'Flat die-cut planner sticker with vibrant harmonious colors, crisp shapes, subtle highlights/shadows, and an optional thin white outer sticker contour.',
  'line-icon':
    'Minimalist clean monoline vector icon with crisp uniform strokes (stroke-linecap="round", stroke-linejoin="round"), clear silhouette, and 1-2 subtle accent fills.',
  watercolor:
    'Soft pastel layered vector illustration using translucent fills, gentle gradients (<linearGradient>/<radialGradient>), and organic curves to evoke a delicate watercolor sticker.',
  emoji:
    'Cute glossy expressive emoji-style vector sticker with friendly rounded shapes, bold cheerful colors, and subtle glossy highlight arcs.',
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

export function buildSvgStickerPromptMessages(
  userPrompt: string,
  style: StickerStylePreset,
): PlannerChatMessage[] {
  const clean = userPrompt.trim().replace(/\s+/g, ' ');
  const styleDesc = SVG_STYLE_GUIDANCE[style] ?? SVG_STYLE_GUIDANCE['flat-sticker'];
  return [
    {
      role: 'system',
      content:
        'You design crisp, charming vector planner stickers as standalone SVG markup. ' +
        'Output ONLY raw valid <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">...</svg> markup with NO prose, NO explanation, and NO markdown fences. ' +
        'Rules: transparent background (do NOT add a full-canvas background rectangle); center the artwork nicely inside viewBox="0 0 128 128" with ~10px padding; ' +
        'use only standard SVG geometry/gradient elements (<path>, <circle>, <ellipse>, <rect>, <polygon>, <polyline>, <line>, <g>, <defs>, <linearGradient>, <radialGradient>, <stop>); ' +
        'NEVER include <script>, <foreignObject>, <image>, external URLs, event handlers, or <text> unless the prompt explicitly asks for letters/numbers.',
    },
    {
      role: 'user',
      content: `Create a vector planner sticker depicting: ${clean}\nStyle: ${styleDesc}`,
    },
  ];
}

/**
 * Extracts a standalone `<svg>...</svg>` element from an LLM reply (stripping
 * reasoning blocks, markdown fences, and surrounding prose) and normalizes the
 * root `xmlns` and `viewBox` attributes before handing it to `sanitizeSvg`.
 */
export function extractSvgFromLlmReply(rawText: string): string | null {
  const stripped = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:svg|xml|html)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const match = /<svg\b[\s\S]*?<\/svg>/i.exec(stripped);
  if (!match) return null;
  let svg = match[0].trim();
  if (!/\bxmlns\s*=/i.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/\bviewBox\s*=/i.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg viewBox="0 0 128 128"');
  }
  return svg;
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
  mode: 'image' | 'svg' | null;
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
  if (provider.kind === 'openai') return OPENAI_PROVIDER_DEFAULTS.baseUrl;
  if (provider.kind === 'gemini') return GEMINI_PROVIDER_DEFAULTS.baseUrl;
  if (provider.kind === 'ideogram') return IDEOGRAM_PROVIDER_DEFAULTS.baseUrl;
  if (provider.kind === 'opencode-go') return OPENCODE_GO_PROVIDER_DEFAULTS.baseUrl;
  return '';
}

function normalizeOpenAiImagesUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/images/generations')) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/images/generations`;
  return `${clean}/v1/images/generations`;
}

function normalizeOpenAiImageEditsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/images/edits')) return clean;
  if (clean.endsWith('/images/generations')) {
    return `${clean.slice(0, -'/images/generations'.length)}/images/edits`;
  }
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return `${clean}/images/edits`;
  return `${clean}/v1/images/edits`;
}

export interface ClipartGenerateServiceOptions {
  db: Database.Database;
  clipart: ClipartService;
  plannerChats?: PlannerChatService;
  settingsEncKey?: Buffer;
  fetchImpl?: FetchLike;
}

export class ClipartGenerateService {
  private readonly db: Database.Database;
  private readonly clipart: ClipartService;
  private plannerChats: PlannerChatService | null;
  private readonly settingsEncKey?: Buffer;
  private readonly fetchImpl?: FetchLike;

  constructor(opts: ClipartGenerateServiceOptions) {
    this.db = opts.db;
    this.clipart = opts.clipart;
    this.plannerChats = opts.plannerChats ?? null;
    this.settingsEncKey = opts.settingsEncKey;
    this.fetchImpl = opts.fetchImpl;
  }

  attachPlannerChats(plannerChats: PlannerChatService): void {
    this.plannerChats = plannerChats;
  }

  describeImageModel(modelRef?: string | null): StickerImageModelDescriptor {
    const settings = readPlannerSettings(this.db);
    const ref = modelRef ?? settings.stickerImageModelId;
    if (!ref) {
      return {
        configured: false,
        mode: null,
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

    const modelRow: PlannerModelRow | null = modelRef
      ? resolvePlannerModel(this.db, ref).row
      : readPlannerModelById(this.db, ref);
    if (!modelRow || !plannerModelHasCapability(modelRow, 'image')) {
      return {
        configured: false,
        mode: null,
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
        mode: null,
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
      mode: 'image',
      modelRowId: modelRow.id,
      modelId: modelRow.modelId,
      modelLabel: modelRow.label,
      providerId: provider.id,
      providerKind: provider.kind,
      providerLabel: provider.label,
      providerBaseUrl: baseUrl || null,
      costDisclosure: `Generating a raster sticker sends your prompt to ${target} using ${modelRow.label} and incurs per-image provider API charges.`,
    };
  }

  describeSvgModel(): StickerImageModelDescriptor {
    const target = this.plannerChats?.resolveFastPromptTarget({
      requireChatCapability: true,
      retry: false,
    });
    if (!target) {
      return {
        configured: false,
        mode: null,
        modelRowId: null,
        modelId: null,
        modelLabel: null,
        providerId: null,
        providerKind: null,
        providerLabel: null,
        providerBaseUrl: null,
        costDisclosure:
          'No chat model configured for Vector (SVG) sticker generation. Configure a chat provider/model in Settings → Providers and Models.',
      };
    }

    const baseUrl = effectiveProviderBaseUrl(target.provider);
    const providerTarget = baseUrl ? `${target.provider.label} (${baseUrl})` : target.provider.label;
    return {
      configured: true,
      mode: 'svg',
      modelRowId: target.modelId,
      modelId: target.modelId,
      modelLabel: target.label,
      providerId: target.provider.id,
      providerKind: target.provider.kind,
      providerLabel: target.provider.label,
      providerBaseUrl: baseUrl || null,
      costDisclosure: `Generates a transparent vector SVG sticker via ${providerTarget} using ${target.label} (no separate image-generation API required).`,
    };
  }

  describeConfiguredModel(requestedMode: StickerGenerationMode = 'auto'): StickerImageModelDescriptor {
    if (requestedMode === 'image') {
      return this.describeImageModel();
    }
    if (requestedMode === 'svg') {
      return this.describeSvgModel();
    }
    const imageDesc = this.describeImageModel();
    if (imageDesc.configured) return imageDesc;
    const svgDesc = this.describeSvgModel();
    if (svgDesc.configured) return svgDesc;
    return {
      ...imageDesc,
      costDisclosure:
        'No Sticker image model or chat model configured. Add any chat model (for Vector SVG stickers) or an `image`-capable model in Settings → Providers and Models.',
    };
  }

  getStatus(): StickerGenerateStatusResponse {
    const imageDesc = this.describeImageModel();
    const svgDesc = this.describeSvgModel();
    const active = imageDesc.configured ? imageDesc : svgDesc.configured ? svgDesc : this.describeConfiguredModel('auto');
    return {
      configured: active.configured,
      modelId: active.modelRowId,
      modelLabel: active.modelLabel,
      providerLabel: active.providerLabel,
      providerBaseUrl: active.providerBaseUrl,
      costDisclosure: active.costDisclosure,
      mode: active.mode,
      imageConfigured: imageDesc.configured,
      imageModelLabel: imageDesc.configured ? imageDesc.modelLabel : null,
      imageProviderLabel: imageDesc.configured ? imageDesc.providerLabel : null,
      svgConfigured: svgDesc.configured,
      svgModelLabel: svgDesc.configured ? svgDesc.modelLabel : null,
      svgProviderLabel: svgDesc.configured ? svgDesc.providerLabel : null,
    };
  }

  private async invokeImageModel(
    provider: PlannerProviderRow,
    modelRow: PlannerModelRow,
    fullPrompt: string,
    opts: {
      aspectRatio?: GeneratedImageAspectRatio;
      transparent?: boolean;
      maxBytes?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    const fetchFn = this.fetchImpl ?? fetch;
    const maxBytes = opts.maxBytes ?? MAX_STICKER_RASTER_BYTES;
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
            parameters: {
              sampleCount: 1,
              outputOptions: { mimeType: 'image/png' },
              ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
            },
          }),
          signal: imageRequestSignal(opts.signal),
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

      // Gemini multimodal image generation (`gemini-2.5-flash-image`, `nano-banana-*`, etc.)
      const url = geminiV1BetaUrl(
        effectiveProviderBaseUrl(provider),
        `/models/${encodeURIComponent(bareModel)}:generateContent`,
      );
      const promptWithRatio =
        opts.aspectRatio && opts.aspectRatio !== '1:1'
          ? `${fullPrompt}\n\nTarget aspect ratio: ${opts.aspectRatio}.`
          : fullPrompt;
      const callGeminiImage = (modalities: string[]) =>
        fetchFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: promptWithRatio }] }],
            generationConfig: { responseModalities: modalities },
          }),
          signal: imageRequestSignal(opts.signal),
        });

      let res = await callGeminiImage(['IMAGE']);
      if (res.status === 400) {
        const retryRes = await callGeminiImage(['TEXT', 'IMAGE']);
        if (retryRes.ok) {
          res = retryRes;
        }
      }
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
          content?: {
            parts?: Array<{
              inlineData?: { data?: string; mimeType?: string };
              inline_data?: { data?: string; mime_type?: string };
            }>;
          };
        }>;
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const imgPart = parts.find((p) => p.inlineData?.data || p.inline_data?.data);
      const imgData = imgPart?.inlineData?.data ?? imgPart?.inline_data?.data;
      if (!imgData) {
        throw new ClipartError('Gemini image model returned no inline image part.', 'bad_request', 502);
      }
      return {
        bytes: Buffer.from(imgData, 'base64'),
        mimeType: imgPart?.inlineData?.mimeType ?? imgPart?.inline_data?.mime_type ?? 'image/png',
      };
    }

    if (provider.kind === 'ideogram') {
      const apiKey = secret.apiKey;
      if (!apiKey) {
        throw new ClipartError(
          `Provider "${provider.label}" has no API key configured.`,
          'not_configured',
          400,
        );
      }
      try {
        return await ideogramGenerateImage({
          baseUrl: effectiveProviderBaseUrl(provider),
          apiKey,
          model: modelRow.modelId,
          prompt: fullPrompt,
          ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
          maxBytes,
          fetchImpl: fetchFn as typeof fetch,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        throw new ClipartError(
          err instanceof Error ? err.message : String(err),
          'bad_request',
          502,
        );
      }
    }

    if (
      provider.kind === 'claude-oauth' ||
      provider.kind === 'codex-oauth' ||
      provider.kind === 'antigravity-oauth' ||
      provider.kind === 'anthropic' ||
      provider.kind === 'live-stt' ||
      provider.kind === 'audio-openai'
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
        signal: imageRequestSignal(opts.signal),
      });

    const requestedSize = openAiSizeForAspectRatio(opts.aspectRatio);
    let res = await callOpenAi({
      model: modelRow.modelId,
      prompt: fullPrompt,
      n: 1,
      size: requestedSize,
      response_format: 'b64_json',
      ...(opts.transparent ? { background: 'transparent' } : {}),
    });

    // Some OpenAI-compatible gateways reject unknown keys like `background`, `response_format`, or non-square sizes.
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
        signal: imageRequestSignal(opts.signal),
      });
      if (!imgRes.ok) {
        throw new ClipartError(`Failed to fetch generated image (HTTP ${imgRes.status}).`, 'bad_request', 502);
      }
      const buf = Buffer.from(await imgRes.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new ClipartError('Generated image exceeds maximum allowed size.', 'too_large', 413);
      }
      return { bytes: buf, mimeType: imgRes.headers.get('content-type') || 'image/png' };
    }

    throw new ClipartError('Image model returned neither base64 image data nor a valid image URL.', 'bad_request', 502);
  }

  private async invokeEditImageModel(
    provider: PlannerProviderRow,
    modelRow: PlannerModelRow,
    opts: {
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
      signal?: AbortSignal;
    },
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    const fetchFn = this.fetchImpl ?? fetch;
    const maxBytes = opts.maxBytes ?? MAX_GENERATED_IMAGE_BYTES;
    const secret = decryptPlannerProviderSecret(provider, this.settingsEncKey);
    if (secret.error) {
      throw new ClipartError(secret.error, 'not_configured', 400);
    }

    if (provider.kind === 'ideogram') {
      const apiKey = secret.apiKey;
      if (!apiKey) {
        throw new ClipartError(
          `Provider "${provider.label}" has no API key configured.`,
          'not_configured',
          400,
        );
      }
      try {
        return await ideogramEditImage({
          baseUrl: effectiveProviderBaseUrl(provider),
          apiKey,
          model: modelRow.modelId,
          prompt: opts.prompt,
          imageBytes: opts.imageBytes,
          imageMimeType: opts.imageMimeType,
          imageFileName: opts.imageFileName,
          ...(opts.maskBytes ? { maskBytes: opts.maskBytes, maskMimeType: opts.maskMimeType, maskFileName: opts.maskFileName } : {}),
          ...(opts.referenceImages ? { referenceImages: opts.referenceImages } : {}),
          maxBytes,
          fetchImpl: fetchFn as typeof fetch,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        throw new ClipartError(
          err instanceof Error ? err.message : String(err),
          'bad_request',
          502,
        );
      }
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
      if (/\bimagen/i.test(bareModel) || bareModel.toLowerCase().includes('imagen')) {
        throw new ClipartError(
          `Gemini Imagen model "${modelRow.modelId}" does not support generateContent image editing. Select a Gemini native image model (e.g. gemini-nano-banana-3 or gemini-2.5-flash-image), Ideogram, or OpenAI gpt-image-1.`,
          'bad_request',
          400,
        );
      }
      const url = geminiV1BetaUrl(
        effectiveProviderBaseUrl(provider),
        `/models/${encodeURIComponent(bareModel)}:generateContent`,
      );
      const userParts: Array<Record<string, unknown>> = [
        {
          inlineData: {
            mimeType: opts.imageMimeType,
            data: opts.imageBytes.toString('base64'),
          },
        },
      ];
      if (opts.maskBytes && opts.maskBytes.byteLength > 0) {
        userParts.push({
          inlineData: {
            mimeType: opts.maskMimeType || 'image/png',
            data: opts.maskBytes.toString('base64'),
          },
        });
      }
      for (const ref of (opts.referenceImages ?? []).slice(0, 4)) {
        userParts.push({
          inlineData: {
            mimeType: ref.mimeType,
            data: ref.bytes.toString('base64'),
          },
        });
      }
      const instruction = opts.maskBytes
        ? `${opts.prompt}\n\n(The first image is the source image to edit; the second image is the edit mask.)`
        : opts.prompt;
      userParts.push({ text: instruction });

      const callGeminiEdit = (modalities: string[]) =>
        fetchFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: userParts }],
            generationConfig: { responseModalities: modalities },
          }),
          signal: imageRequestSignal(opts.signal),
        });

      let res = await callGeminiEdit(['IMAGE']);
      if (res.status === 400) {
        const retryRes = await callGeminiEdit(['TEXT', 'IMAGE']);
        if (retryRes.ok) {
          res = retryRes;
        }
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new ClipartError(
          `Gemini image edit failed (HTTP ${res.status}): ${text.slice(0, 240)}`,
          'bad_request',
          502,
        );
      }
      const json = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              inlineData?: { data?: string; mimeType?: string };
              inline_data?: { data?: string; mime_type?: string };
            }>;
          };
        }>;
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const imgPart = parts.find((p) => p.inlineData?.data || p.inline_data?.data);
      const imgData = imgPart?.inlineData?.data ?? imgPart?.inline_data?.data;
      if (!imgData) {
        throw new ClipartError('Gemini image model returned no edited image part.', 'bad_request', 502);
      }
      return {
        bytes: Buffer.from(imgData, 'base64'),
        mimeType: imgPart?.inlineData?.mimeType ?? imgPart?.inline_data?.mime_type ?? 'image/png',
      };
    }

    if (
      provider.kind === 'claude-oauth' ||
      provider.kind === 'codex-oauth' ||
      provider.kind === 'antigravity-oauth' ||
      provider.kind === 'anthropic' ||
      provider.kind === 'live-stt' ||
      provider.kind === 'audio-openai'
    ) {
      throw new ClipartError(
        `Provider "${provider.label}" (${provider.kind}) does not expose an image editing API. Pick an Ideogram, Gemini, or OpenAI-compatible image model in Settings.`,
        'not_configured',
        400,
      );
    }

    // OpenAI / OpenAI-compatible `POST /v1/images/edits` (multipart/form-data)
    const baseUrl = effectiveProviderBaseUrl(provider);
    if (!baseUrl) {
      throw new ClipartError(`Provider "${provider.label}" has no base URL configured.`, 'not_configured', 400);
    }
    const url = normalizeOpenAiImageEditsUrl(baseUrl);
    const headers: Record<string, string> = {};
    if (secret.apiKey) {
      headers.authorization = `Bearer ${secret.apiKey}`;
    }

    const buildForm = (includeResponseFormat: boolean): FormData => {
      const form = new FormData();
      form.append('model', modelRow.modelId);
      form.append('prompt', opts.prompt);
      form.append('n', '1');
      if (includeResponseFormat) {
        form.append('response_format', 'b64_json');
      }
      const refs = (opts.referenceImages ?? []).slice(0, 10);
      if (refs.length > 0) {
        // Both OpenAI gpt-image-1 and stable-diffusion.cpp's sd-server accept
        // repeatable `image[]` fields for multi-reference editing, with the
        // first entry serving as the primary / init image.
        form.append(
          'image[]',
          new Blob([new Uint8Array(opts.imageBytes)], { type: opts.imageMimeType }),
          opts.imageFileName,
        );
        for (const ref of refs) {
          form.append(
            'image[]',
            new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType }),
            ref.fileName,
          );
        }
      } else {
        form.append(
          'image',
          new Blob([new Uint8Array(opts.imageBytes)], { type: opts.imageMimeType }),
          opts.imageFileName,
        );
      }
      if (opts.maskBytes && opts.maskBytes.byteLength > 0) {
        form.append(
          'mask',
          new Blob([new Uint8Array(opts.maskBytes)], { type: opts.maskMimeType || 'image/png' }),
          opts.maskFileName || 'mask.png',
        );
      }
      return form;
    };

    let res = await fetchFn(url, {
      method: 'POST',
      headers,
      body: buildForm(true),
      signal: imageRequestSignal(opts.signal),
    });
    if (res.status === 400 || res.status === 422) {
      res = await fetchFn(url, {
        method: 'POST',
        headers,
        body: buildForm(false),
        signal: imageRequestSignal(opts.signal),
      });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ClipartError(
        `Image edit failed (HTTP ${res.status}): ${text.slice(0, 240)}`,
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
        signal: imageRequestSignal(opts.signal),
      });
      if (!imgRes.ok) {
        throw new ClipartError(`Failed to fetch edited image (HTTP ${imgRes.status}).`, 'bad_request', 502);
      }
      const buf = Buffer.from(await imgRes.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new ClipartError('Edited image exceeds maximum allowed size.', 'too_large', 413);
      }
      return { bytes: buf, mimeType: imgRes.headers.get('content-type') || 'image/png' };
    }
    throw new ClipartError('Image edit model returned neither base64 image data nor a valid image URL.', 'bad_request', 502);
  }

  /**
   * Edits an existing raster image using the configured `image`-capable model
   * (Ideogram `/v2/image/precise-edit/<model>`, Gemini `:generateContent`, or
   * OpenAI `/v1/images/edits`).
   */
  async editRawImage(opts: {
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
    modelId?: string;
    signal?: AbortSignal;
  }): Promise<{
    bytes: Buffer;
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    ext: 'png' | 'jpg' | 'webp';
    modelLabel: string;
    providerLabel: string;
    providerBaseUrl: string | null;
  }> {
    const desc = this.describeImageModel(opts.modelId);
    if (!desc.configured || !desc.modelRowId || !desc.providerId || !desc.modelLabel || !desc.providerLabel) {
      throw new ClipartError(
        'No image model configured. Pick an `image`-capable model (e.g. Ideogram `ideogram-4-6`, Gemini `gemini-nano-banana-3`, or OpenAI `gpt-image-1`) in Settings → Providers and Models.',
        'not_configured',
        503,
      );
    }
    const modelRow = readPlannerModelById(this.db, desc.modelRowId);
    const provider = readPlannerProvider(this.db, desc.providerId);
    if (!modelRow || !provider) {
      throw new ClipartError('Configured image model is no longer available.', 'not_configured', 503);
    }

    const raw = await this.invokeEditImageModel(provider, modelRow, {
      ...opts,
      prompt: opts.prompt.trim(),
      maxBytes: MAX_GENERATED_IMAGE_BYTES,
    });
    if (raw.bytes.byteLength === 0 || raw.bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) {
      throw new ClipartError(
        `Edited image size (${raw.bytes.byteLength} bytes) is invalid or exceeds limit.`,
        raw.bytes.byteLength > MAX_GENERATED_IMAGE_BYTES ? 'too_large' : 'bad_request',
        raw.bytes.byteLength > MAX_GENERATED_IMAGE_BYTES ? 413 : 502,
      );
    }
    const detected = detectRasterImageFormat(raw.bytes, raw.mimeType);
    return {
      bytes: raw.bytes,
      mimeType: detected.mimeType,
      ext: detected.ext,
      modelLabel: desc.modelLabel,
      providerLabel: desc.providerLabel,
      providerBaseUrl: desc.providerBaseUrl,
    };
  }

  /**
   * Generates a general raster image (UI mockup, illustration, diagram, etc.)
   * using the configured `image`-capable model, preserving original dimensions
   * and format without sticker background removal.
   */
  async generateRawImage(opts: {
    prompt: string;
    aspectRatio?: GeneratedImageAspectRatio;
    modelId?: string;
    signal?: AbortSignal;
  }): Promise<{
    bytes: Buffer;
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    ext: 'png' | 'jpg' | 'webp';
    modelLabel: string;
    providerLabel: string;
    providerBaseUrl: string | null;
  }> {
    const desc = this.describeImageModel(opts.modelId);
    if (!desc.configured || !desc.modelRowId || !desc.providerId || !desc.modelLabel || !desc.providerLabel) {
      throw new ClipartError(
        'No image-generation model configured. Pick an `image`-capable model (e.g. Gemini `gemini-2.5-flash-image` / `imagen-*` or OpenAI `gpt-image-1`) in Settings → Providers and Models.',
        'not_configured',
        503,
      );
    }
    const modelRow = readPlannerModelById(this.db, desc.modelRowId);
    const provider = readPlannerProvider(this.db, desc.providerId);
    if (!modelRow || !provider) {
      throw new ClipartError('Configured image-generation model is no longer available.', 'not_configured', 503);
    }

    const raw = await this.invokeImageModel(provider, modelRow, opts.prompt.trim(), {
      ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
      transparent: false,
      maxBytes: MAX_GENERATED_IMAGE_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (raw.bytes.byteLength === 0 || raw.bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) {
      throw new ClipartError(
        `Generated image size (${raw.bytes.byteLength} bytes) is invalid or exceeds limit.`,
        raw.bytes.byteLength > MAX_GENERATED_IMAGE_BYTES ? 'too_large' : 'bad_request',
        raw.bytes.byteLength > MAX_GENERATED_IMAGE_BYTES ? 413 : 502,
      );
    }
    const detected = detectRasterImageFormat(raw.bytes, raw.mimeType);
    return {
      bytes: raw.bytes,
      mimeType: detected.mimeType,
      ext: detected.ext,
      modelLabel: desc.modelLabel,
      providerLabel: desc.providerLabel,
      providerBaseUrl: desc.providerBaseUrl,
    };
  }

  private async invokeSvgChatModel(
    userPrompt: string,
    style: StickerStylePreset,
  ): Promise<{ svg: string; modelLabel: string; providerLabel: string }> {
    if (!this.plannerChats) {
      throw new ClipartError(
        'Chat model service is not available for Vector (SVG) sticker generation.',
        'not_configured',
        503,
      );
    }
    const target = this.plannerChats.resolveFastPromptTarget({
      requireChatCapability: true,
      retry: false,
    });
    if (!target) {
      throw new ClipartError(
        'No chat model configured for Vector (SVG) sticker generation. Configure a chat provider/model in Settings → Providers and Models.',
        'not_configured',
        503,
      );
    }

    const messages = buildSvgStickerPromptMessages(userPrompt, style);
    let content = '';
    for await (const evt of this.plannerChats.streamFastPrompt({
      target,
      messages,
      signal: AbortSignal.timeout(SVG_GEN_TIMEOUT_MS),
    })) {
      if (evt.type === 'text_delta') {
        content += evt.text;
      } else if (evt.type === 'done' && evt.content) {
        content = evt.content;
      }
    }

    const svg = extractSvgFromLlmReply(content);
    if (!svg) {
      throw new ClipartError(
        `${target.label} did not return valid <svg> markup. Try rephrasing your sticker prompt or switching models.`,
        'bad_request',
        502,
      );
    }

    return {
      svg,
      modelLabel: target.label,
      providerLabel: target.provider.label,
    };
  }

  async generateSticker(
    req: GenerateStickerRequest,
    opts?: { autoTagger?: StickerAutoTagger | null },
  ): Promise<GenerateStickerResponse> {
    const requestedMode: StickerGenerationMode = req.mode ?? 'auto';
    const desc = this.describeConfiguredModel(requestedMode);
    if (!desc.configured || !desc.mode || !desc.modelLabel || !desc.providerLabel) {
      throw new ClipartError(desc.costDisclosure, 'not_configured', 503);
    }

    const style: StickerStylePreset = req.style ?? 'flat-sticker';
    const explicitOccasions = (req.occasions ?? []).filter((o): o is StickerOccasion =>
      VALID_OCCASION_SET.has(o),
    );
    const displayName = summarizeStickerNameFromPrompt(req.prompt);

    if (desc.mode === 'svg') {
      const svgResult = await this.invokeSvgChatModel(req.prompt, style);
      const inferred = inferStickerMetadataFromKeywords({
        name: req.prompt,
        tags: ['ai-generated', 'vector', style],
        explicitOccasions,
      });
      const tags = [...new Set(['ai-generated', 'vector', style, ...inferred.tags])].slice(0, 30);

      const ingested = await this.clipart.ingestSticker({
        fileName: `${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'ai-sticker'}.svg`,
        bytes: Buffer.from(svgResult.svg, 'utf8'),
        name: displayName,
        description: `AI-generated vector (${style}) sticker: ${req.prompt.trim().slice(0, 220)}`,
        tags,
        occasions: inferred.occasions,
        category: inferred.category,
        style,
        pack: 'ai-generated',
        defaultSize: 'small',
        source: 'ai-generated',
        license: 'AI Generated',
        attribution: `Generated (SVG) by ${svgResult.modelLabel} (${svgResult.providerLabel})`,
        aiPrompt: req.prompt.trim(),
        aiModel: `${svgResult.modelLabel} (${svgResult.providerLabel})`,
        autoTagger: opts?.autoTagger ?? null,
        mergeAutoTag: true,
      });

      return {
        ok: true,
        sticker: ingested.sticker,
        modelLabel: svgResult.modelLabel,
        providerLabel: svgResult.providerLabel,
        backgroundRemoved: false,
        generationMode: 'svg',
        ...(ingested.autoTagModel ? { autoTagModel: ingested.autoTagModel } : {}),
      };
    }

    if (!desc.modelRowId || !desc.providerId) {
      throw new ClipartError(desc.costDisclosure, 'not_configured', 503);
    }
    const modelRow = readPlannerModelById(this.db, desc.modelRowId);
    const provider = readPlannerProvider(this.db, desc.providerId);
    if (!modelRow || !provider) {
      throw new ClipartError('Configured Sticker image model is no longer available.', 'not_configured', 503);
    }

    const fullPrompt = buildStickerGenerationPrompt(req.prompt, style);
    const rawImage = await this.invokeImageModel(provider, modelRow, fullPrompt, {
      transparent: true,
      maxBytes: MAX_STICKER_RASTER_BYTES,
    });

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

    const inferred = inferStickerMetadataFromKeywords({
      name: req.prompt,
      tags: ['ai-generated', style],
      explicitOccasions,
    });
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
      generationMode: 'image',
      ...(ingested.autoTagModel ? { autoTagModel: ingested.autoTagModel } : {}),
    };
  }
}
